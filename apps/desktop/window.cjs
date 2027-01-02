const {networkFetch}=require('../../packages/core/network.cjs')
const { app, BrowserWindow } = require('electron')

// Keep Node and the catalog out of the video renderer.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.whenReady().then(async () => {
  const smoke = process.env.NOPPA_DESKTOP_SMOKE === '1'
  const win = new BrowserWindow({
    width: 1160, height: 740, minWidth: 780, minHeight: 480,
    show: !smoke, backgroundColor: '#0a0b10',
    webPreferences: { preload:join(__dirname,'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: !smoke }
  })
  // This renderer only loads the local capability server (including video and
  // credentials). All provider traffic originates in Core or Electron main.
  if (process.platform==='win32') await win.webContents.session.setProxy({mode:'direct'})
  if (smoke) win.webContents.setAudioMuted(true)
  await register(win,smoke)
  win.setMenu(null)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', e => e.preventDefault())
  win.webContents.on('render-process-gone', () => app.exit(1))
  if (smoke) {
    win.webContents.on('console-message', (_, level, msg) => {
      const line = typeof level === 'object' ? level.message : msg
      if (/^CHECK [a-z -]+$/.test(line)) console.log(line)
      if (process.env.NOPPA_TRACK_TEST==='details') {
        // Chromium's fullscreen request needs a user gesture in a hidden test window.
        if (line==='test-fullscreen') void win.webContents.executeJavaScript("document.getElementById('full').click()",true)
        if (process.env.NOPPA_DETAIL_CAPTURE==='1' && ['test-detail','test-dock'].includes(line)) {
          // Resize forces the hidden compositor to present the latest selected episode.
          const [width,height]=win.getContentSize()
          win.setContentSize(width+1,height)
          setTimeout(()=>void win.webContents.capturePage().then(image=>fs.writeFileSync(join(__dirname,'../../.temp',line+'.png'),image.toPNG())),150)
        }
      }
      if (line==='test-profile' && process.env.NOPPA_TRACK_TEST==='offline' && process.env.NOPPA_DETAIL_CAPTURE==='1') {
        const [width,height]=win.getContentSize()
        win.setContentSize(width+1,height)
        setTimeout(()=>void win.webContents.capturePage().then(image=>fs.writeFileSync(join(__dirname,'../../.temp/test-profile.png'),image.toPNG())),200)
      }
      if (line === 'desktop-pass') app.exit(0)
      if (line === 'desktop-fail') app.exit(1)
    })
    setTimeout(() => app.exit(2), ['providers','batch'].includes(process.env.NOPPA_TRACK_TEST) ? 150000 : 30000)
  }
  await win.loadURL(process.env.NOPPA_WINDOW_URL)
}).catch(() => app.exit(1))
app.on('window-all-closed', () => app.quit())
const {ipcMain,safeStorage,dialog}=require('electron')
const {join}=require('node:path')
const fs=require('node:fs')
const {serviceRoot,danmu}=require('./service.cjs')

// Store only an OS-encrypted blob outside the catalog. Tests never read the
// regular profile or contact a configured provider.
async function register(win,smoke) {
  // Smoke runs get a separate profile, including across a test restart.
  const tokenPath=join(smoke ? require('node:path').dirname(process.env.NOPPA_DB) : app.getPath('userData'),'noppa-tmdb.bin')
  const endpoint=new URL('credential',process.env.NOPPA_WINDOW_URL)
  async function publish(value,saved=false) {
    const result=await networkFetch(endpoint,{method:'POST',body:value,redirect:'error',
      headers:{'X-Noppa-Import':process.env.NOPPA_IMPORT_KEY,'X-Noppa-Saved':saved?'1':'0'}})
    if (!result.ok) throw Error()
  }
  let tokenError=false
  if (fs.existsSync(tokenPath)) {
    try { await publish(safeStorage.decryptString(fs.readFileSync(tokenPath))) }
    catch { tokenError=true }
  }
  const path=join(app.getPath('userData'),'noppa-danmu.bin')
  // A cover is a disposable UI asset keyed by Work or, for ungrouped media,
  // by item. Never write alongside the original video or import the source path.
  const directory=smoke ? fs.mkdtempSync(join(app.getPath('temp'),'noppa-cover-test-'))
    : join(app.getPath('userData'),'noppa-covers')
  let config={address:'',auto:false}
  let unreadable=false
  if (!smoke && fs.existsSync(path)) {
    try { config=JSON.parse(safeStorage.decryptString(fs.readFileSync(path))) }
    catch { unreadable=true }
  }
  ipcMain.handle('desktop',async(event,action,data={})=>{
    if (event.sender!==win.webContents || event.senderFrame!==win.webContents.mainFrame ||
        event.senderFrame.url!==process.env.NOPPA_WINDOW_URL) return null
    try {
      if (action==='token' || action==='saveToken' || action==='clearToken') {
        if (action==='saveToken') {
          const value=data.value.trim().replace(/^Bearer\s+/i,'')
          if (!/^[!-~]{1,1200}$/.test(value) || !safeStorage.isEncryptionAvailable() ||
              process.platform==='linux' && safeStorage.getSelectedStorageBackend?.()==='basic_text') throw Error()
          fs.writeFileSync(tokenPath+'.tmp',safeStorage.encryptString(value),{mode:0o600})
          fs.renameSync(tokenPath+'.tmp',tokenPath)
          tokenError=true
          await publish(value,true)
          tokenError=false
        } else if (action==='clearToken') {
          fs.rmSync(tokenPath,{force:true})
          await publish('')
          tokenError=false
        }
        const {configured}=await (await networkFetch(endpoint)).json()
        return {saved:fs.existsSync(tokenPath),configured,tokenError}
      }
      if (action==='cover' || action==='saveCover') {
        if (!/^[a-f0-9-]{36}$/.test(data.id)) throw Error()
        const file=join(directory,data.id+'.jpg')
        if (action==='cover') {
          if (!fs.existsSync(file)) return null
          return 'data:image/jpeg;base64,'+(await fs.promises.readFile(file)).toString('base64')
        }
        if (typeof data.url!=='string' || data.url.length>1500000 ||
            !data.url.startsWith('data:image/jpeg;base64,')) throw Error()
        fs.mkdirSync(directory,{recursive:true})
        fs.writeFileSync(file+'.tmp',Buffer.from(data.url.split(',')[1],'base64'))
        fs.renameSync(file+'.tmp',file)
        return true
      }
      if ((action==='folder' || action==='install-model') && !smoke) {
        const selection=await dialog.showOpenDialog(win,action==='folder'?{properties:['openDirectory']}:
          {properties:['openFile'],filters:[{name:'Noppa Qwen CPU',extensions:['zip']}]})
        if (selection.canceled) return false
        const response=await networkFetch(new URL(action,process.env.NOPPA_WINDOW_URL),{
          method:'POST',body:selection.filePaths[0],headers:{'X-Noppa-Import':process.env.NOPPA_IMPORT_KEY}
        })
        if (!response.ok) throw Error()
        return await response.json()
      }
      if (action==='save' && !smoke) {
        const address=data.clear ? '' : data.address ? serviceRoot(data.address) : config.address
        const next={address,auto:!!address && data.auto===true}
        if (address) {
          if (!safeStorage.isEncryptionAvailable() || process.platform==='linux' && safeStorage.getSelectedStorageBackend?.()==='basic_text') throw Error()
          fs.writeFileSync(path+'.tmp',safeStorage.encryptString(JSON.stringify(next)),{mode:0o600})
          fs.renameSync(path+'.tmp',path)
        } else if (data.clear) fs.rmSync(path,{force:true})
        else throw Error()
        config=next
        unreadable=false
      }
      if (action==='settings' || action==='save') return {configured:!!config.address,auto:config.auto,unreadable}
      return await danmu(config,action,data)
    } catch { return {failed:true} }
  })
}

const {networkFetch}=require('../../packages/core/network.cjs')
const { app, BrowserWindow, ipcMain, safeStorage, dialog } = require('electron')
const { join, dirname } = require('node:path')
const fs = require('node:fs')
const {serviceRoot,danmu}=require('./service.cjs')

// Keep Node and the catalog out of the video renderer.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.whenReady().then(async () => {
  const isSmokeRun = process.env.NOPPA_DESKTOP_SMOKE === '1'
  const mainWindow = new BrowserWindow({
    width: 1160, height: 740, minWidth: 780, minHeight: 480,
    show: !isSmokeRun, backgroundColor: '#0a0b10',
    webPreferences: { preload:join(__dirname,'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: !isSmokeRun }
  })
  // This renderer only loads the local capability server (including video and
  // credentials). All provider traffic originates in Core or Electron main.
  if (process.platform==='win32') await mainWindow.webContents.session.setProxy({mode:'direct'})
  if (isSmokeRun) mainWindow.webContents.setAudioMuted(true)
  await registerIpcHandlers(mainWindow,isSmokeRun)
  mainWindow.setMenu(null)
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', navigationEvent => navigationEvent.preventDefault())
  mainWindow.webContents.on('render-process-gone', () => app.exit(1))
  if (isSmokeRun) {
    mainWindow.webContents.on('console-message', (_event, level, legacyMessage) => {
      const line = typeof level === 'object' ? level.message : legacyMessage
      if (/^CHECK [a-z -]+$/.test(line)) console.log(line)
      if (process.env.NOPPA_TRACK_TEST==='details') {
        // Chromium's fullscreen request needs a user gesture in a hidden test window.
        if (line==='test-fullscreen')
          void mainWindow.webContents.executeJavaScript("document.getElementById('full').click()",true)
        if (process.env.NOPPA_DETAIL_CAPTURE==='1' && ['test-detail','test-dock'].includes(line)) {
          // Resize forces the hidden compositor to present the latest selected episode.
          const [width,height]=mainWindow.getContentSize()
          mainWindow.setContentSize(width+1,height)
          setTimeout(()=>void mainWindow.webContents.capturePage().then(image=>
            fs.writeFileSync(join(__dirname,'../../.temp',line+'.png'),image.toPNG())),150)
        }
      }
      if (line==='test-profile' && process.env.NOPPA_TRACK_TEST==='offline' && process.env.NOPPA_DETAIL_CAPTURE==='1') {
        const [width,height]=mainWindow.getContentSize()
        mainWindow.setContentSize(width+1,height)
        setTimeout(()=>void mainWindow.webContents.capturePage().then(image=>
          fs.writeFileSync(join(__dirname,'../../.temp/test-profile.png'),image.toPNG())),200)
      }
      if (line === 'desktop-pass') app.exit(0)
      if (line === 'desktop-fail') app.exit(1)
    })
    setTimeout(() => app.exit(2), ['providers','batch'].includes(process.env.NOPPA_TRACK_TEST) ? 150000 : 30000)
  }
  await mainWindow.loadURL(process.env.NOPPA_WINDOW_URL)
}).catch(() => app.exit(1))
app.on('window-all-closed', () => app.quit())

// Store only an OS-encrypted blob outside the catalog. Tests never read the
// regular profile or contact a configured provider.
async function registerIpcHandlers(mainWindow,isSmokeRun) {
  // Smoke runs get a separate profile, including across a test restart.
  const tokenFilePath=join(isSmokeRun ? dirname(process.env.NOPPA_DB) : app.getPath('userData'),'noppa-tmdb.bin')
  const credentialEndpoint=new URL('credential',process.env.NOPPA_WINDOW_URL)
  async function publishCredential(tokenValue,persisted=false) {
    const response=await networkFetch(credentialEndpoint,{method:'POST',body:tokenValue,redirect:'error',
      headers:{'X-Noppa-Import':process.env.NOPPA_IMPORT_KEY,'X-Noppa-Saved':persisted?'1':'0'}})
    if (!response.ok) throw Error()
  }
  let credentialError=false
  if (fs.existsSync(tokenFilePath)) {
    try { await publishCredential(safeStorage.decryptString(fs.readFileSync(tokenFilePath))) }
    catch { credentialError=true }
  }
  const danmuConfigPath=join(app.getPath('userData'),'noppa-danmu.bin')
  // A cover is a disposable UI asset keyed by Work or, for ungrouped media,
  // by item. Never write alongside the original video or import the source path.
  const coverDirectory=isSmokeRun ? fs.mkdtempSync(join(app.getPath('temp'),'noppa-cover-test-'))
    : join(app.getPath('userData'),'noppa-covers')
  let danmuConfig={address:'',auto:false}
  let danmuConfigUnreadable=false
  if (!isSmokeRun && fs.existsSync(danmuConfigPath)) {
    try { danmuConfig=JSON.parse(safeStorage.decryptString(fs.readFileSync(danmuConfigPath))) }
    catch { danmuConfigUnreadable=true }
  }
  ipcMain.handle('desktop',async(ipcEvent,actionName,payload={})=>{
    // Only the exact main frame may use this capability bridge. Returning null
    // for another sender avoids disclosing whether the operation would succeed.
    if (ipcEvent.sender!==mainWindow.webContents || ipcEvent.senderFrame!==mainWindow.webContents.mainFrame ||
        ipcEvent.senderFrame.url!==process.env.NOPPA_WINDOW_URL) return null
    try {
      if (actionName==='token' || actionName==='saveToken' || actionName==='clearToken') {
        if (actionName==='saveToken') {
          const tokenValue=payload.value.trim().replace(/^Bearer\s+/i,'')
          // Linux's basic_text backend is not encryption; reject storing secrets
          // there rather than trusting a misleading safeStorage capability flag.
          if (!/^[!-~]{1,1200}$/.test(tokenValue) || !safeStorage.isEncryptionAvailable() ||
              process.platform==='linux' && safeStorage.getSelectedStorageBackend?.()==='basic_text')
            throw Error()
          fs.writeFileSync(tokenFilePath+'.tmp',safeStorage.encryptString(tokenValue),{mode:0o600})
          fs.renameSync(tokenFilePath+'.tmp',tokenFilePath)
          credentialError=true
          await publishCredential(tokenValue,true)
          credentialError=false
        } else if (actionName==='clearToken') {
          fs.rmSync(tokenFilePath,{force:true})
          await publishCredential('')
          credentialError=false
        }
        const {configured}=await (await networkFetch(credentialEndpoint)).json()
        return {saved:fs.existsSync(tokenFilePath),configured,tokenError:credentialError}
      }
      if (actionName==='cover' || actionName==='saveCover') {
        if (typeof payload.id!=='string' || !/^[a-f0-9-]{36}$/.test(payload.id)) throw Error()
        const coverFile=join(coverDirectory,payload.id+'.jpg')
        if (actionName==='cover') {
          if (!fs.existsSync(coverFile)) return null
          return 'data:image/jpeg;base64,'+(await fs.promises.readFile(coverFile)).toString('base64')
        }
        if (typeof payload.url!=='string' || payload.url.length>1500000 ||
            !payload.url.startsWith('data:image/jpeg;base64,')) throw Error()
        fs.mkdirSync(coverDirectory,{recursive:true})
        fs.writeFileSync(coverFile+'.tmp',Buffer.from(payload.url.split(',')[1],'base64'))
        fs.renameSync(coverFile+'.tmp',coverFile)
        return true
      }
      if ((actionName==='folder' || actionName==='install-model') && !isSmokeRun) {
        // The native picker supplies the filesystem path. The renderer never
        // gets to choose an arbitrary path for a scan or model import.
        const selection=await dialog.showOpenDialog(mainWindow,actionName==='folder'?{properties:['openDirectory']}:
          {properties:['openFile'],filters:[{name:'Noppa Qwen CPU',extensions:['zip']}]})
        if (selection.canceled) return false
        const importResponse=await networkFetch(new URL(actionName,process.env.NOPPA_WINDOW_URL),{
          method:'POST',body:selection.filePaths[0],headers:{'X-Noppa-Import':process.env.NOPPA_IMPORT_KEY}
        })
        if (!importResponse.ok) throw Error()
        return await importResponse.json()
      }
      if (actionName==='save' && !isSmokeRun) {
        const address=payload.clear ? '' : payload.address ? serviceRoot(payload.address) : danmuConfig.address
        const nextDanmuConfig={address,auto:!!address && payload.auto===true}
        if (address) {
          if (!safeStorage.isEncryptionAvailable() || process.platform==='linux' &&
              safeStorage.getSelectedStorageBackend?.()==='basic_text') throw Error()
          fs.writeFileSync(danmuConfigPath+'.tmp',
            safeStorage.encryptString(JSON.stringify(nextDanmuConfig)),{mode:0o600})
          fs.renameSync(danmuConfigPath+'.tmp',danmuConfigPath)
        } else if (payload.clear) fs.rmSync(danmuConfigPath,{force:true})
        else throw Error()
        danmuConfig=nextDanmuConfig
        danmuConfigUnreadable=false
      }
      if (actionName==='settings' || actionName==='save')
        return {configured:!!danmuConfig.address,auto:danmuConfig.auto,unreadable:danmuConfigUnreadable}
      return await danmu(danmuConfig,actionName,payload)
    } catch { return {failed:true} }
  })
}

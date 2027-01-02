const { app, BrowserWindow } = require('electron')

// Keep Node and the catalog out of the video renderer.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.whenReady().then(async () => {
  const smoke = process.env.NOPPA_DESKTOP_SMOKE === '1'
  const win = new BrowserWindow({
    width: 1160, height: 740, minWidth: 780, minHeight: 480,
    show: !smoke, backgroundColor: '#101216',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: !smoke }
  })
  if (smoke) win.webContents.setAudioMuted(true)
  win.setMenu(null)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', e => e.preventDefault())
  win.webContents.on('render-process-gone', () => app.exit(1))
  if (smoke) {
    win.webContents.on('console-message', (_, level, msg) => {
      const line = typeof level === 'object' ? level.message : msg
      if (/^CHECK [a-z -]+$/.test(line)) console.log(line)
      if (line === 'desktop-pass') app.exit(0)
      if (line === 'desktop-fail') app.exit(1)
    })
    setTimeout(() => app.exit(2), 30000)
  }
  await win.loadURL(process.env.NOPPA_WINDOW_URL)
}).catch(() => app.exit(1))
app.on('window-all-closed', () => app.quit())

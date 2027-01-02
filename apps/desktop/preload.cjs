const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('desktop',{
  invoke:(action,data)=>ipcRenderer.invoke('desktop',action,data)
})

const { contextBridge, ipcRenderer } = require('electron')
// Expose one narrow IPC entry point; the main process validates the sender and
// every action before reading files or handling credentials.
contextBridge.exposeInMainWorld('desktop',{
  invoke:(action,payload)=>ipcRenderer.invoke('desktop',action,payload)
})

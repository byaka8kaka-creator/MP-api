const { contextBridge,ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('panel',{
  invoke:(action,data)=>ipcRenderer.invoke('admin',action,data),
  progress:fn=>{ ipcRenderer.on('progress',(_,message)=>fn(message)); }
});

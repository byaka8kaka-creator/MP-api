const { contextBridge,ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('panel',{invoke:(action,data)=>ipcRenderer.invoke('admin',action,data)});

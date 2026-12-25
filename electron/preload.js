// 预加载脚本：只向渲染页面暴露受控 API
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('astApi', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  openFile: () => ipcRenderer.invoke('dialog:open-file'),
  saveFile: (payload) => ipcRenderer.invoke('dialog:save-file', payload),
  deobfuscate: (payload) => ipcRenderer.invoke('deobfuscate', payload),
  cancel: () => ipcRenderer.invoke('deobfuscate-cancel'),
  onStage: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('deobfuscate-stage', listener);
    return () => ipcRenderer.removeListener('deobfuscate-stage', listener);
  },
});
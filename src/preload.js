'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('studio', {
  getMeta: () => ipcRenderer.invoke('studio:meta'),
  saveSettings: (next) => ipcRenderer.invoke('studio:saveSettings', next),
  probeDevice: (opts) => ipcRenderer.invoke('studio:probeDevice', opts),
  armDump: (opts) => ipcRenderer.invoke('studio:armDump', opts),
  pickFile: (opts) => ipcRenderer.invoke('studio:pickFile', opts),
  openRunsDir: () => ipcRenderer.invoke('studio:openRunsDir'),
  exportFile: (kind) => ipcRenderer.invoke('studio:exportFile', kind),
  listRuns: () => ipcRenderer.invoke('studio:listRuns'),
  saveRun: (payload) => ipcRenderer.invoke('studio:saveRun', payload),
  analyzeRun: (label) => ipcRenderer.invoke('studio:analyzeRun', label),
  importQuickAnalyze: (filePath) => ipcRenderer.invoke('studio:importQuickAnalyze', { filePath }),
  pathForFile: (file) => (webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : file.path),
});

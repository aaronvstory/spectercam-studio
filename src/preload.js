'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('studio', {
  getMeta: () => ipcRenderer.invoke('studio:meta'),
  saveSettings: (next) => ipcRenderer.invoke('studio:saveSettings', next),
  probeDevice: (opts) => ipcRenderer.invoke('studio:probeDevice', opts),
  applyPhysicsLevels: (opts) => ipcRenderer.invoke('studio:applyPhysicsLevels', opts),
  pullSnapshot: (opts) => ipcRenderer.invoke('studio:pullSnapshot', opts),
  armDump: (opts) => ipcRenderer.invoke('studio:armDump', opts),

  // Built-in 1-click HTTP/HTTPS/WSS Capture Proxy
  proxyStatus: () => ipcRenderer.invoke('studio:proxyStatus'),
  proxyStart: (opts) => ipcRenderer.invoke('studio:proxyStart', opts),
  proxyStop: () => ipcRenderer.invoke('studio:proxyStop'),
  proxyStartCapture: (opts) => ipcRenderer.invoke('studio:proxyStartCapture', opts),
  proxyStopAndAnalyze: (opts) => ipcRenderer.invoke('studio:proxyStopAndAnalyze', opts),
  onProxyStats: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('studio:proxy-stats', fn);
    return () => ipcRenderer.removeListener('studio:proxy-stats', fn);
  },

  // Built-in Camera Tester Web App Server
  testerStatus: () => ipcRenderer.invoke('studio:testerStatus'),
  testerStart: () => ipcRenderer.invoke('studio:testerStart'),
  testerStop: () => ipcRenderer.invoke('studio:testerStop'),
  testerOpenLocal: () => ipcRenderer.invoke('studio:testerOpenLocal'),
  onTesterState: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('studio:tester-state', fn);
    return () => ipcRenderer.removeListener('studio:tester-state', fn);
  },

  // Files & Runs
  pickFile: (opts) => ipcRenderer.invoke('studio:pickFile', opts),
  pickFiles: (opts) => ipcRenderer.invoke('studio:pickFiles', opts),
  pickDirectory: (opts) => ipcRenderer.invoke('studio:pickDirectory', opts),
  pickSshKey: () => ipcRenderer.invoke('studio:pickSshKey'),
  openRunsDir: () => ipcRenderer.invoke('studio:openRunsDir'),
  openRunFolder: (label) => ipcRenderer.invoke('studio:openRunFolder', label),
  exportFile: (kind) => ipcRenderer.invoke('studio:exportFile', kind),
  exportRedactedHar: (srcPath) => ipcRenderer.invoke('studio:exportRedactedHar', srcPath),
  listRuns: () => ipcRenderer.invoke('studio:listRuns'),
  getFixtureRefs: (opts) => ipcRenderer.invoke('studio:getFixtureRefs', opts),
  scoreClip: (filePath) => ipcRenderer.invoke('studio:scoreClip', { filePath }),
  scoreDeviceClip: () => ipcRenderer.invoke('studio:scoreDeviceClip'),
  getPassFailSummary: () => ipcRenderer.invoke('studio:getPassFailSummary'),

  // Studies & Delivered-Stream Calibration
  listStudies: () => ipcRenderer.invoke('studio:listStudies'),
  getStudySummary: (opts) => ipcRenderer.invoke('studio:getStudySummary', opts),
  setActiveStudy: (studyId) => ipcRenderer.invoke('studio:setActiveStudy', { studyId }),
  createStudy: (spec) => ipcRenderer.invoke('studio:createStudy', spec),
  updateStudyArm: (opts) => ipcRenderer.invoke('studio:updateStudyArm', opts),
  addStudyArm: (opts) => ipcRenderer.invoke('studio:addStudyArm', opts),
  removeStudyArm: (opts) => ipcRenderer.invoke('studio:removeStudyArm', opts),
  exportStudy: (opts) => ipcRenderer.invoke('studio:exportStudy', opts),
  openStudyExports: () => ipcRenderer.invoke('studio:openStudyExports'),
  assignRunToArm: (opts) => ipcRenderer.invoke('studio:assignRunToArm', opts),
  getCalibration: () => ipcRenderer.invoke('studio:getCalibration'),
  recommendPhysics: (metrics) => ipcRenderer.invoke('studio:recommendPhysics', metrics),
  refitCalibration: (opts) => ipcRenderer.invoke('studio:refitCalibration', opts),
  resetCalibration: (opts) => ipcRenderer.invoke('studio:resetCalibration', opts),
  saveRun: (payload) => ipcRenderer.invoke('studio:saveRun', payload),
  updateRun: (label, patch) => ipcRenderer.invoke('studio:updateRun', { label, patch }),
  deleteRun: (label) => ipcRenderer.invoke('studio:deleteRun', label),
  analyzeRun: (label) => ipcRenderer.invoke('studio:analyzeRun', label),
  attachVendorPdf: (label, pdfPath) => ipcRenderer.invoke('studio:attachVendorPdf', { label, pdfPath }),
  attachBundle: (label, filePaths) => ipcRenderer.invoke('studio:attachBundle', { label, filePaths }),
  reanalyzeProfile: (label, profile) => ipcRenderer.invoke('studio:reanalyzeProfile', { label, profile }),
  loadBaseline: () => ipcRenderer.invoke('studio:loadBaseline'),
  importQuickAnalyze: (filePath) => ipcRenderer.invoke('studio:importQuickAnalyze', { filePath }),
  pathForFile: (file) => (webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : file.path),

  // Clip Lab — submissions + corpus analysis
  clipLabList: () => ipcRenderer.invoke('studio:clipLabList'),
  clipLabMeta: () => ipcRenderer.invoke('studio:clipLabMeta'),
  clipLabConfig: (patch) => ipcRenderer.invoke('studio:clipLabConfig', patch),
  clipLabCreate: (opts) => ipcRenderer.invoke('studio:clipLabCreate', opts),
  clipLabClone: (id) => ipcRenderer.invoke('studio:clipLabClone', { id }),
  clipLabUpdate: (id, patch) => ipcRenderer.invoke('studio:clipLabUpdate', { id, patch }),
  clipLabDelete: (id) => ipcRenderer.invoke('studio:clipLabDelete', { id }),
  clipLabPickFiles: (id, role) => ipcRenderer.invoke('studio:clipLabPickFiles', { id, role }),
  clipLabIngestPaths: (id, role, paths) => ipcRenderer.invoke('studio:clipLabIngestPaths', { id, role, paths }),
  clipLabSetTarget: (id, name) => ipcRenderer.invoke('studio:clipLabSetTarget', { id, name }),
  clipLabProfiles: () => ipcRenderer.invoke('studio:clipLabProfiles'),
  clipLabSaveProfile: (name, patch) => ipcRenderer.invoke('studio:clipLabSaveProfile', { name, patch }),
  clipLabApplyProfile: (id, name) => ipcRenderer.invoke('studio:clipLabApplyProfile', { id, name }),
  clipLabDeleteProfile: (name) => ipcRenderer.invoke('studio:clipLabDeleteProfile', { name }),
  clipLabAnalyze: (id) => ipcRenderer.invoke('studio:clipLabAnalyze', { id }),
  clipLabAnalyzeAll: (ids) => ipcRenderer.invoke('studio:clipLabAnalyzeAll', { ids }),
  clipLabThumb: (id) => ipcRenderer.invoke('studio:clipLabThumb', { id }),
  clipLabTrajectory: (id) => ipcRenderer.invoke('studio:clipLabTrajectory', { id }),
  clipLabCompare: (ids, strata) => ipcRenderer.invoke('studio:clipLabCompare', { ids, strata }),
  clipLabExport: (ids) => ipcRenderer.invoke('studio:clipLabExport', { ids }),
  clipLabExportCsv: (ids) => ipcRenderer.invoke('studio:clipLabExportCsv', { ids }),
  clipLabImport: () => ipcRenderer.invoke('studio:clipLabImport'),
  clipLabCorpus: () => ipcRenderer.invoke('studio:clipLabCorpus'),
  clipLabOpenFolder: (id) => ipcRenderer.invoke('studio:clipLabOpenFolder', { id }),

  // Auto-updater
  checkUpdate: () => ipcRenderer.invoke('studio:checkUpdate'),
  downloadUpdate: () => ipcRenderer.invoke('studio:downloadUpdate'),
  installUpdate: () => ipcRenderer.invoke('studio:installUpdate'),
  openReleases: () => ipcRenderer.invoke('studio:openReleases'),
  onUpdateState: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('studio:update-state', fn);
    return () => ipcRenderer.removeListener('studio:update-state', fn);
  },

  // Window drag helpers for macOS 27 hiddenInset titlebar
  dragWindow: (on) => ipcRenderer.invoke('studio:dragWindow', on),
  toggleZoom: () => ipcRenderer.invoke('studio:toggleZoom'),
});

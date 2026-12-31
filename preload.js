'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const SMOKE = process.argv.includes('--omnipdf-smoke');

contextBridge.exposeInMainWorld('omnipdf', {
  openFile: () => ipcRenderer.invoke('file:open'),
  openPath: (filePath) => ipcRenderer.invoke('file:openPath', filePath),
  save: (payload) => ipcRenderer.invoke('file:save', payload),
  saveAs: (payload) => ipcRenderer.invoke('file:saveAs', payload),
  printDocument: () => ipcRenderer.invoke('print:document'),
  listRecent: () => ipcRenderer.invoke('recent:list'),
  removeRecent: (filePath) => ipcRenderer.invoke('recent:remove', filePath),
  savePosition: (payload) => ipcRenderer.invoke('recent:position', payload),
  clearRecent: () => ipcRenderer.invoke('recent:clear'),
  edit: (payload) => ipcRenderer.invoke('core:edit', payload),
  pageBoxes: (payload) => ipcRenderer.invoke('core:pageBoxes', payload),
  sign: (payload) => ipcRenderer.invoke('core:sign', payload),
  ocr: (payload) => ipcRenderer.invoke('core:ocr', payload),
  extract: (payload) => ipcRenderer.invoke('core:extract', payload),
  certInfo: () => ipcRenderer.invoke('cert:info'),
  listSignatures: () => ipcRenderer.invoke('signatures:list'),
  saveSignature: (payload) => ipcRenderer.invoke('signatures:save', payload),
  deleteSignature: (id) => ipcRenderer.invoke('signatures:delete', id),
  reveal: (filePath) => ipcRenderer.invoke('shell:reveal', filePath),
  appInfo: () => ipcRenderer.invoke('app:info'),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
  onFullscreen: (handler) => {
    const listener = (_event, isFullscreen) => handler(Boolean(isFullscreen));
    ipcRenderer.on('window:fullscreen', listener);
    return () => ipcRenderer.removeListener('window:fullscreen', listener);
  },
  onGpuLost: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('gpu:lost', listener);
    return () => ipcRenderer.removeListener('gpu:lost', listener);
  },
  updateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdate: (handler) => {
    const listener = (_event, status) => handler(status);
    ipcRenderer.on('update:status', listener);
    return () => ipcRenderer.removeListener('update:status', listener);
  },
  onMenu: (handler) => {
    const listener = (_event, action) => handler(action);
    ipcRenderer.on('menu', listener);
    return () => ipcRenderer.removeListener('menu', listener);
  },
  onOpenPaths: (handler) => {
    const listener = (_event, paths) => handler(paths);
    ipcRenderer.on('openPaths', listener);
    return () => ipcRenderer.removeListener('openPaths', listener);
  },
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  // Real input for the smoke suite; absent from normal app runs.
  ...(SMOKE
    ? {
        smokeKey: (key) => ipcRenderer.invoke('smoke:key', key),
        smokeResize: (width, height) => ipcRenderer.invoke('smoke:resize', width, height),
      }
    : {}),
});

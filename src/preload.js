'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const inv = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('api', {
  getSettings: inv('settings:get'),
  setTheme: inv('theme:set'),
  setSettings: inv('settings:set'),
  pickFolder: inv('dialog:folder'),
  resolveDir: inv('fs:resolveDir'),
  list: inv('fs:list'),
  watch: inv('fs:watch'),
  onChanged: (cb) => ipcRenderer.on('fs:changed', () => cb()),
  check: inv('ops:check'),
  execute: inv('ops:execute'),
  duplicate: inv('ops:duplicate'),
  trash: inv('ops:trash'),
  undo: inv('ops:undo'),
  maxNumber: inv('ops:maxNumber'),
  numbered: inv('ops:numbered'),
  shift: inv('ops:shift'),
  listDirs: inv('fs:listDirs'),
  removeEmptyDir: inv('fs:removeEmptyDir'),
  setGroupHotkeys: inv('groups:hotkeys'),
  onGroupActivate: (cb) => ipcRenderer.on('group:activate', (_e, i) => cb(i)),
  freeName: inv('fs:freeName'),
  showItem: inv('shell:show'),
  openPath: inv('shell:open'),
  copyImage: inv('clip:image'),
  paste: inv('clip:paste'),
  startDrag: (files) => ipcRenderer.send('drag:start', files),
  pathForFile: (file) => webUtils.getPathForFile(file),
  updateState: inv('update:state'),
  checkUpdate: inv('update:check'),
  installUpdate: inv('update:install'),
  openRelease: inv('update:open'),
  onUpdate: (cb) => ipcRenderer.on('update', (_e, st) => cb(st)),
});

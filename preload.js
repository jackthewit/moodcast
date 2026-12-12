const { contextBridge, ipcRenderer, webUtils } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');

contextBridge.exposeInMainWorld('api', {
  // 파일 선택
  openVideos: () => ipcRenderer.invoke('dialog:openVideos'),
  openAudios: () => ipcRenderer.invoke('dialog:openAudios'),

  // 파일 접근 (renderer의 fetch(file://)는 차단되므로 preload에서 읽는다)
  readFile: async (p) => {
    const b = await fs.promises.readFile(p);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
  fileExists: (p) => ipcRenderer.invoke('file:exists', p),
  fileURL: (p) => pathToFileURL(p).href,
  joinPath: (...parts) => path.join(...parts),
  basename: (p) => path.basename(p),
  extname: (p) => path.extname(p).toLowerCase(),
  pathForFile: (file) => webUtils.getPathForFile(file),

  // 상태 저장/복원
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (data) => ipcRenderer.invoke('state:save', data),

  // 내장 음원
  libraryManifest: () => ipcRenderer.invoke('library:manifest'),

  // PPT 변환
  convertPpt: (p) => ipcRenderer.invoke('ppt:convert', p),

  // 출력 창
  listDisplays: () => ipcRenderer.invoke('displays:list'),
  openOutput: (displayId) => ipcRenderer.invoke('output:open', displayId),
  closeOutput: () => ipcRenderer.invoke('output:close'),
  outputIsOpen: () => ipcRenderer.invoke('output:isOpen'),
  sendOutputCmd: (cmd) => ipcRenderer.send('output:cmd', cmd),
  onOutputOpened: (fn) => ipcRenderer.on('output:opened', fn),
  onOutputClosed: (fn) => ipcRenderer.on('output:closed', fn),
  onOutputReady: (fn) => ipcRenderer.on('output:ready', fn),

  // 출력 창 쪽에서 쓰는 통로
  onVisualCmd: (fn) => ipcRenderer.on('visual:cmd', (_e, cmd) => fn(cmd)),
  notifyOutputReady: () => ipcRenderer.send('output:ready'),
  sendOutputKey: (key) => ipcRenderer.send('output:key', key),
  onRemoteKey: (fn) => ipcRenderer.on('remote:key', (_e, key) => fn(key)),
  onUpdateStatus: (fn) => ipcRenderer.on('update:status', (_e, s) => fn(s)),
});

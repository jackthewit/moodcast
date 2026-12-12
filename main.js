const { app, BrowserWindow, ipcMain, dialog, screen, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const updater = require('./updater');

let win = null; // 조종(메인) 창
let outWin = null; // 외부 스크린 출력 창
let sleepBlockerId = null;
let upd = null;

const statePath = () => path.join(app.getPath('userData'), 'state.json');
const pptCacheDir = () => path.join(app.getPath('userData'), 'ppt-cache');

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 1080,
    minHeight: 640,
    backgroundColor: '#131417',
    title: 'MoodCast',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.loadFile('index.html');
  win.on('closed', () => {
    win = null;
    if (outWin && !outWin.isDestroyed()) outWin.close();
  });
}

app.whenReady().then(() => {
  // 행사 중 잠자기·화면 꺼짐 방지 (끊김 사고 방지)
  sleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // 자동 업데이트: 한가하면 바로 반영, 공연 중이면 앱을 끌 때 반영
  upd = updater.create({
    app,
    isBusy: async () => {
      if (outWin && !outWin.isDestroyed()) return true; // 외부 송출 중
      try {
        if (win && !win.isDestroyed()) {
          return !!(await win.webContents.executeJavaScript('window.__mcBusy ? window.__mcBusy() : false', true));
        }
      } catch (_) {}
      return false;
    },
    onStatus: (s) => {
      try { if (win && !win.isDestroyed()) win.webContents.send('update:status', s); } catch (_) {}
    },
  });
  upd.start();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  if (upd) upd.onQuit(); // 준비된 업데이트가 있으면 꺼진 뒤 바꿔 끼움
  if (sleepBlockerId != null && powerSaveBlocker.isStarted(sleepBlockerId)) {
    powerSaveBlocker.stop(sleepBlockerId);
  }
});

// ── 파일 선택 대화상자 ─────────────────────────────────
ipcMain.handle('dialog:openVideos', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '영상·PPT·PDF 추가',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '영상·슬라이드', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'pdf', 'ppt', 'pptx'] },
      { name: '모든 파일', extensions: ['*'] },
    ],
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('dialog:openAudios', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '오디오 파일 추가',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '오디오 파일', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'aiff', 'aif'] },
      { name: '모든 파일', extensions: ['*'] },
    ],
  });
  return result.canceled ? [] : result.filePaths;
});

// ── 상태 저장/복원 ────────────────────────────────────
ipcMain.handle('state:load', async () => {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return null;
  }
});

ipcMain.handle('state:save', async (_e, data) => {
  try {
    fs.writeFileSync(statePath(), JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('file:exists', async (_e, p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});

// ── 내장 음원 ─────────────────────────────────────────
const soundsDir = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'sounds') : path.join(__dirname, 'sounds');

ipcMain.handle('library:manifest', async () => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(soundsDir(), 'manifest.json'), 'utf8'));
    return { dir: soundsDir(), manifest };
  } catch {
    return null;
  }
});

// ── PPT → PDF 변환 (LibreOffice 있을 때만) ─────────────
function findSoffice() {
  const candidates = process.platform === 'darwin'
    ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
    : process.platform === 'win32'
      ? ['C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe']
      : ['/usr/bin/soffice', '/usr/local/bin/soffice'];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

ipcMain.handle('ppt:convert', async (_e, pptPath) => {
  try {
    const st = fs.statSync(pptPath);
    const base = path.basename(pptPath).replace(/[^\w가-힣.-]+/g, '_');
    const cacheKey = `${base}_${st.size}_${Math.floor(st.mtimeMs)}`;
    const dir = pptCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const cached = path.join(dir, cacheKey + '.pdf');
    if (fs.existsSync(cached)) return { ok: true, pdf: cached, cached: true };

    const soffice = findSoffice();
    if (!soffice) {
      return {
        ok: false,
        reason: 'no-soffice',
        error: '이 컴퓨터에 LibreOffice가 없어 PPT를 자동 변환할 수 없습니다.\nPowerPoint나 Keynote에서 「PDF로 내보내기」 한 뒤 그 PDF를 추가해 주세요.',
      };
    }

    // soffice는 출력 파일 이름을 지정할 수 없어 임시 폴더에 변환 후 캐시 이름으로 옮긴다
    const tmpOut = path.join(dir, 'tmp_' + Date.now());
    fs.mkdirSync(tmpOut, { recursive: true });
    await new Promise((resolve, reject) => {
      execFile(soffice, ['--headless', '--convert-to', 'pdf', '--outdir', tmpOut, pptPath],
        { timeout: 120000 }, (err) => (err ? reject(err) : resolve()));
    });
    const made = fs.readdirSync(tmpOut).find(f => f.toLowerCase().endsWith('.pdf'));
    if (!made) throw new Error('변환 결과 PDF가 없습니다');
    fs.renameSync(path.join(tmpOut, made), cached);
    fs.rmSync(tmpOut, { recursive: true, force: true });
    return { ok: true, pdf: cached };
  } catch (err) {
    return { ok: false, reason: 'convert-failed', error: 'PPT 변환에 실패했습니다: ' + String(err.message || err) + '\nPDF로 내보내서 추가하면 확실하게 동작합니다.' };
  }
});

// ── 외부 스크린 출력 창 ───────────────────────────────
ipcMain.handle('displays:list', async () => {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    label: d.label || `화면 ${i + 1}`,
    width: d.size.width,
    height: d.size.height,
    primary: d.id === primary.id,
    internal: d.internal,
  }));
});

ipcMain.handle('output:open', async (_e, displayId) => {
  const displays = screen.getAllDisplays();
  const target = displays.find(d => d.id === displayId) || displays[displays.length - 1];
  if (outWin && !outWin.isDestroyed()) {
    outWin.setBounds(target.bounds);
    outWin.setFullScreen(true);
    outWin.show();
    return true;
  }
  outWin = new BrowserWindow({
    x: target.bounds.x,
    y: target.bounds.y,
    width: target.bounds.width,
    height: target.bounds.height,
    frame: false,
    backgroundColor: '#000000',
    title: 'MoodCast 출력',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  outWin.setMenuBarVisibility(false);
  await outWin.loadFile('output.html');
  outWin.setFullScreen(true);
  outWin.on('closed', () => {
    outWin = null;
    if (win && !win.isDestroyed()) win.webContents.send('output:closed');
  });
  if (win && !win.isDestroyed()) win.webContents.send('output:opened');
  return true;
});

ipcMain.handle('output:close', async () => {
  if (outWin && !outWin.isDestroyed()) outWin.close();
  return true;
});

ipcMain.handle('output:isOpen', async () => !!(outWin && !outWin.isDestroyed()));

// 메인 → 출력 창으로 화면 명령 전달
ipcMain.on('output:cmd', (_e, cmd) => {
  if (outWin && !outWin.isDestroyed()) outWin.webContents.send('visual:cmd', cmd);
});

// 출력 창 준비 완료 → 메인에 알림 (현재 화면 다시 보내도록)
ipcMain.on('output:ready', () => {
  if (win && !win.isDestroyed()) win.webContents.send('output:ready');
});

// 출력 창에서 눌린 키(프리젠터 리모컨 포함) → 메인 창으로 전달
ipcMain.on('output:key', (_e, key) => {
  if (win && !win.isDestroyed()) win.webContents.send('remote:key', key);
});

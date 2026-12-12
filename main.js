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

// 한 번만 켜지게 (두 개가 뜨면 소리가 겹치고 자동 업데이트도 서로 꼬임)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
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
    const base = path.basename(pptPath).normalize('NFC').replace(/[^\w가-힣.-]+/g, '_');
    const cacheKey = `${base}_${st.size}_${Math.floor(st.mtimeMs)}`;
    const dir = pptCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const cached = path.join(dir, cacheKey + '.pdf');
    if (fs.existsSync(cached)) return { ok: true, pdf: cached, cached: true };

    // 변환 수단을 차례로 시도: LibreOffice → (맥) PowerPoint → Keynote → (윈도우) PowerPoint(COM)
    const tries = [];
    const soffice = findSoffice();
    if (soffice) tries.push(['LibreOffice', () => convertWithSoffice(soffice, pptPath, dir, cached)]);
    if (process.platform === 'darwin') {
      if (fs.existsSync('/Applications/Microsoft PowerPoint.app')) tries.push(['PowerPoint', () => convertWithOsa('powerpoint', pptPath, cached)]);
      if (fs.existsSync('/Applications/Keynote.app')) tries.push(['Keynote', () => convertWithOsa('keynote', pptPath, cached)]);
    } else if (process.platform === 'win32') {
      tries.push(['PowerPoint', () => convertWithPowerShell(pptPath, cached)]);
    }
    if (!tries.length) {
      return {
        ok: false,
        reason: 'no-converter',
        error: '이 컴퓨터에 변환할 프로그램(LibreOffice·PowerPoint·Keynote)이 없습니다.\nPowerPoint나 Keynote에서 「PDF로 내보내기」 한 뒤 그 PDF를 추가해 주세요.',
      };
    }
    const errors = [];
    for (const [name, fn] of tries) {
      try {
        await fn();
        if (fs.existsSync(cached)) return { ok: true, pdf: cached, via: name };
        errors.push(`${name}: 결과 PDF가 없음`);
      } catch (err) {
        errors.push(`${name}: ${String(err.message || err).slice(0, 200)}`);
      }
    }
    return { ok: false, reason: 'convert-failed', error: 'PPT 변환에 실패했습니다.\n' + errors.join('\n') + '\nPDF로 내보내서 추가하면 확실하게 동작합니다.' };
  } catch (err) {
    return { ok: false, reason: 'convert-failed', error: 'PPT 변환에 실패했습니다: ' + String(err.message || err) + '\nPDF로 내보내서 추가하면 확실하게 동작합니다.' };
  }
});

// soffice는 출력 파일 이름을 지정할 수 없어 임시 폴더에 변환 후 캐시 이름으로 옮긴다
async function convertWithSoffice(soffice, pptPath, dir, cached) {
  const tmpOut = path.join(dir, 'tmp_' + Date.now());
  fs.mkdirSync(tmpOut, { recursive: true });
  try {
    await new Promise((resolve, reject) => {
      execFile(soffice, ['--headless', '--convert-to', 'pdf', '--outdir', tmpOut, pptPath],
        { timeout: 120000 }, (err) => (err ? reject(err) : resolve()));
    });
    const made = fs.readdirSync(tmpOut).find(f => f.toLowerCase().endsWith('.pdf'));
    if (!made) throw new Error('변환 결과 PDF가 없습니다');
    fs.renameSync(path.join(tmpOut, made), cached);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

// 맥: PowerPoint 또는 Keynote를 애플스크립트로 시켜 PDF로 저장 (처음 한 번 자동화 허용 창이 뜰 수 있음)
// 샌드박스 앱이 한글·공백 경로에 바로 저장하지 못하는 경우가 있어(-50),
// 영문 임시 경로에 저장한 뒤 캐시 자리로 옮긴다. 입력도 같은 이유로 임시 복사본을 쓴다.
async function convertWithOsa(kind, pptPath, cached) {
  // 문서가 다 열리기 전에 저장이 돌면 PDF가 중간에서 잘린다(빈 쪽 포함).
  // 열림 완료를 기다리고, 저장 뒤 쪽수가 슬라이드 수보다 적으면 더 기다렸다가 한 번 더 시도한다.
  let lastErr = null;
  for (const extraDelay of kind === 'powerpoint' ? [3, 10] : [0]) {
    try {
      await convertWithOsaOnce(kind, pptPath, cached, extraDelay);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('변환 실패');
}

// PDF 바이트에서 쪽수를 대략 센다 (못 세면 0)
function countPdfPages(buf) {
  try {
    const m = buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g);
    return m ? m.length : 0;
  } catch (_) { return 0; }
}

async function convertWithOsaOnce(kind, pptPath, cached, extraDelay) {
  // Office 샌드박스가 허락 없이 읽고 쓸 수 있는 자리(그룹 컨테이너)를 쓰면 「파일 액세스 부여」 창이 안 뜬다
  const officeDir = path.join(app.getPath('home'), 'Library', 'Group Containers', 'UBF8T346G9.Office');
  const base = (kind === 'powerpoint' && fs.existsSync(officeDir)) ? path.join(officeDir, 'mc_ppt') : '/tmp';
  fs.mkdirSync(base, { recursive: true });
  const tag = 'mc_ppt_' + Date.now();
  const tmpIn = path.join(base, tag + path.extname(pptPath).toLowerCase());
  const tmpOut = path.join(base, tag + '.pdf');
  fs.copyFileSync(pptPath, tmpIn);
  const esc = (p) => p.replace(/"/g, '\\"');
  const script = kind === 'powerpoint'
    ? [
        'tell application "Microsoft PowerPoint"',
        `  open (POSIX file "${esc(tmpIn)}")`,
        '  set pres to active presentation',
        '  set n to 0',
        '  repeat with i from 1 to 240',
        '    try',
        '      set n to (count of slides of pres)',
        '    end try',
        '    if n > 0 then exit repeat',
        '    delay 0.5',
        '  end repeat',
        `  delay ${extraDelay}`,
        `  save pres in (POSIX file "${esc(tmpOut)}") as save as PDF`,
        '  close pres saving no',
        '  return n',
        'end tell',
      ].join('\n')
    : [
        'tell application "Keynote"',
        `  open (POSIX file "${esc(tmpIn)}")`,
        '  repeat with i from 1 to 120',
        '    if (count of documents) > 0 then exit repeat',
        '    delay 0.5',
        '  end repeat',
        '  if (count of documents) = 0 then error "문서가 열리지 않았습니다"',
        '  set doc to front document',
        '  set n to (count of slides of doc)',
        `  export doc to (POSIX file "${esc(tmpOut)}") as PDF`,
        '  close doc saving no',
        '  return n',
        'end tell',
      ].join('\n');
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFile('/usr/bin/osascript', ['-e', script], { timeout: 300000 },
        (err, out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(out || ''))));
    });
    if (!fs.existsSync(tmpOut)) throw new Error('변환 결과 PDF가 없습니다');
    const slideCount = parseInt(stdout.trim(), 10) || 0;
    const pageCount = countPdfPages(fs.readFileSync(tmpOut));
    if (slideCount > 0 && pageCount > 0 && pageCount < slideCount) {
      throw new Error(`변환이 중간에 잘렸습니다 (${slideCount}장 중 ${pageCount}쪽만 저장됨)`);
    }
    fs.copyFileSync(tmpOut, cached);
  } finally {
    try { fs.rmSync(tmpIn, { force: true }); } catch (_) {}
    try { fs.rmSync(tmpOut, { force: true }); } catch (_) {}
  }
}

// 윈도우: 설치된 PowerPoint를 COM으로 시켜 PDF로 저장
async function convertWithPowerShell(pptPath, cached) {
  const esc = (p) => p.replace(/'/g, "''");
  const ps = [
    '$ErrorActionPreference = "Stop"',
    '$pp = New-Object -ComObject PowerPoint.Application',
    `$p = $pp.Presentations.Open('${esc(pptPath)}', $true, $false, $false)`,
    `$p.SaveAs('${esc(cached)}', 32)`,
    '$p.Close()',
    '$pp.Quit()',
  ].join('; ');
  await new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 180000, windowsHide: true },
      (err, _o, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve()));
  });
}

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

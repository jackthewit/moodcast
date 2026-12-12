'use strict';

// 자동 업데이트 (시리얼무비플레이어 방식의 간단판)
//
// 배포 정보 latest.json(릴리스에 함께 올림):
//   { version, date, notes, files: { 'darwin-arm64': { url, sha512, size }, 'win32-x64': {…} } }
//   맥 = 앱을 묶은 .zip, 윈도우 = 설치 파일(.exe, NSIS)
//
// 동작:
//   켤 때(4초 뒤)와 6시간마다 확인 → 새 버전이면 받아서 검증 후 준비
//   · 한가하면(출력 창 없음·소리 없음·송출 없음) 바로 바꿔 끼우고 다시 켬
//   · 공연 중이면 "준비됨"으로 두고, 앱을 끌 때 바꿔 끼움(다시 켜지 않음)
// 맥(서명 없음): zip을 풀어 두었다가 앱이 꺼진 뒤 .app 교체, 실패하면 원래대로 되돌림.
// 윈도우: NSIS 조용한 설치(/S). 설정(state.json)은 userData에 있어 그대로 남는다.

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const REPO = 'jackthewit/moodcast';
const DEFAULT_FEED = `https://github.com/${REPO}/releases/latest/download/latest.json`;
const FIRST_CHECK_MS = 4 * 1000;
const CHECK_EVERY_MS = 6 * 3600 * 1000;

function cmpVer(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1; }
  return 0;
}

function request(url, { asBuffer = true, onData, timeoutMs = 30000 } = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'MoodCast-updater', 'Cache-Control': 'no-cache' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 8) {
        res.resume();
        resolve(request(new URL(res.headers.location, url).toString(), { asBuffer, onData, timeoutMs }, redirects + 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const total = Number(res.headers['content-length']) || 0;
      const chunks = [];
      let got = 0;
      res.on('data', (c) => { got += c.length; if (asBuffer) chunks.push(c); if (onData) onData(c, got, total); });
      res.on('end', () => resolve(asBuffer ? Buffer.concat(chunks) : got));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('응답 없음(시간 초과)')));
    req.on('error', reject);
  });
}

// app: electron app, isBusy: async () => boolean, onStatus: (st) => void
function create({ app, isBusy, onStatus }) {
  const feed = process.env.MC_UPDATE_FEED || DEFAULT_FEED;
  const platformKey = `${process.platform}-${process.arch}`;
  const dir = path.join(app.getPath('userData'), 'updates');
  const packaged = app.isPackaged || !!process.env.MC_UPDATE_FEED;
  const st = { state: 'idle', current: app.getVersion(), latest: null, progress: 0, message: '' };
  const pendingFile = path.join(dir, 'pending.json');
  let prepared = null;   // { version, kind: 'mac'|'win', path }
  let installing = false;
  let busyFlag = false;
  let failedVersion = null; // 설치했는데 적용이 안 된 버전 — 같은 버전을 되풀이해 설치하지 않음(무한 교체 방지)
  let timers = [];

  const set = (patch) => { Object.assign(st, patch); try { onStatus && onStatus({ ...st, prepared: prepared ? prepared.version : null }); } catch (_) {} };

  function cleanupOld() {
    // 직전에 설치한 업데이트가 실제로 적용됐는지 확인
    try {
      const p = JSON.parse(fs.readFileSync(pendingFile, 'utf-8'));
      fs.rmSync(pendingFile, { force: true });
      if (cmpVer(st.current, p.to) < 0) failedVersion = p.to;
    } catch (_) {}
    try {
      for (const n of fs.readdirSync(dir)) {
        if (/^\d+\.\d+\.\d+/.test(n) && cmpVer(n, st.current) <= 0) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
      }
    } catch (_) {}
  }

  async function check(startup) {
    if (busyFlag || installing) return;
    if (!packaged) return;
    if (!['darwin-arm64', 'darwin-x64', 'win32-x64'].includes(platformKey)) return;
    if (prepared && st.state === 'ready') return;
    busyFlag = true;
    set({ state: 'checking', message: '' });
    try {
      const info = JSON.parse((await request(`${feed}${feed.includes('?') ? '&' : '?'}t=${Date.now()}`, { timeoutMs: 20000 })).toString('utf-8'));
      if (!info || !info.version) throw new Error('배포 정보가 이상해요');
      if (cmpVer(info.version, st.current) <= 0) { set({ state: 'latest', latest: info.version, message: '' }); return; }
      if (failedVersion && cmpVer(info.version, failedVersion) <= 0) {
        set({ state: 'error', latest: info.version, message: `${failedVersion} 설치가 적용되지 않아 같은 버전은 다시 설치하지 않아요` });
        return;
      }
      const f = info.files && info.files[platformKey];
      if (!f || !f.url) throw new Error(`${info.version}에 이 컴퓨터(${platformKey})용 파일이 없어요`);
      set({ latest: info.version });
      await download(info.version, f);
      // 한가하면 바로 반영(켤 때 찾은 업데이트는 즉시), 아니면 끌 때 반영
      let busyNow = true;
      try { busyNow = await isBusy(); } catch (_) {}
      if (!busyNow) install(true, startup ? '켤 때 찾은 업데이트' : '한가할 때 자동 반영');
    } catch (e) {
      set({ state: 'error', message: `업데이트 확인 실패: ${e && e.message}` });
    } finally { busyFlag = false; }
  }

  async function download(version, f) {
    const vdir = path.join(dir, version);
    fs.rmSync(vdir, { recursive: true, force: true });
    fs.mkdirSync(vdir, { recursive: true });
    const name = decodeURIComponent(path.basename(new URL(f.url).pathname)) || (process.platform === 'win32' ? 'setup.exe' : 'app.zip');
    const file = path.join(vdir, name);
    const out = fs.createWriteStream(file);
    const hash = crypto.createHash('sha512');
    set({ state: 'downloading', progress: 0 });
    let last = 0;
    await request(f.url, {
      asBuffer: false,
      timeoutMs: 120000,
      onData: (c, got, total) => {
        out.write(c); hash.update(c);
        const now = Date.now();
        if (now - last > 500) { last = now; set({ progress: (total || f.size) ? got / (total || f.size) : 0 }); }
      },
    });
    await new Promise((r) => out.end(r));
    if (f.sha512 && hash.digest('base64') !== f.sha512) {
      fs.rmSync(vdir, { recursive: true, force: true });
      throw new Error('받은 파일이 손상됨(확인값 다름)');
    }
    if (process.platform === 'darwin') {
      const ex = path.join(vdir, 'app');
      fs.mkdirSync(ex, { recursive: true });
      await new Promise((resolve, reject) => execFile('/usr/bin/ditto', ['-x', '-k', file, ex], (err) => (err ? reject(new Error(`압축 풀기 실패: ${err.message}`)) : resolve())));
      const appName = fs.readdirSync(ex).find((n) => n.endsWith('.app'));
      if (!appName) throw new Error('받은 파일에 앱이 없어요');
      fs.rmSync(file, { force: true });
      prepared = { version, kind: 'mac', path: path.join(ex, appName) };
    } else {
      prepared = { version, kind: 'win', path: file };
    }
    set({ state: 'ready', progress: 1, message: '' });
  }

  function macAppPath() { return path.resolve(process.execPath, '..', '..', '..'); }

  // reopen: 바꿔 끼운 뒤 다시 켤지 (켤 때 자동 반영 = 켬 / 사용자가 끌 때 반영 = 안 켬)
  function spawnInstaller(reopen) {
    if (prepared.kind === 'mac') {
      const cur = macAppPath();
      if (!cur.endsWith('.app')) return false;
      try { fs.accessSync(path.dirname(cur), fs.constants.W_OK); } catch (_) { return false; }
      try { fs.writeFileSync(pendingFile, JSON.stringify({ from: st.current, to: prepared.version, at: new Date().toISOString() })); } catch (_) {}
      const script = path.join(dir, 'swap.sh');
      fs.writeFileSync(script, [
        '#!/bin/bash',
        '# 앱이 꺼질 때까지 기다렸다가 .app을 새것으로 바꿔 끼운다. 실패하면 되돌림.',
        'PID="$1"; OLD="$2"; NEW="$3"; LOG="$4"; REOPEN="$5"',
        'for i in $(seq 1 150); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done',
        'BK="$OLD.old-$$"',
        'echo "$(date) 바꾸기 시작 $OLD" >> "$LOG"',
        'if mv "$OLD" "$BK" && mv "$NEW" "$OLD"; then',
        '  xattr -dr com.apple.quarantine "$OLD" 2>/dev/null',
        '  rm -rf "$BK"',
        '  echo "$(date) 바꾸기 성공" >> "$LOG"',
        'else',
        '  echo "$(date) 바꾸기 실패 — 되돌림" >> "$LOG"',
        '  [ -d "$BK" ] && [ ! -d "$OLD" ] && mv "$BK" "$OLD"',
        'fi',
        '[ "$REOPEN" = "1" ] && open "$OLD" --args --updated',
        '',
      ].join('\n'), { mode: 0o755 });
      const child = spawn('/bin/bash', [script, String(process.pid), cur, prepared.path, path.join(dir, 'swap.log'), reopen ? '1' : '0'], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      try { fs.writeFileSync(pendingFile, JSON.stringify({ from: st.current, to: prepared.version, at: new Date().toISOString() })); } catch (_) {}
      const args = reopen ? ['/S', '--updated', '--force-run'] : ['/S', '--updated'];
      const child = spawn(prepared.path, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
    return true;
  }

  function install(reopen, reason) {
    if (!prepared || installing) return false;
    installing = true;
    set({ state: 'installing', message: reason || '' });
    if (!spawnInstaller(reopen)) { installing = false; set({ state: 'ready', message: '앱 폴더에 쓸 수 없어 끌 때 반영하지 못해요' }); return false; }
    setTimeout(() => app.quit(), 300);
    return true;
  }

  // 앱을 끌 때: 준비된 업데이트가 있으면 바꿔 끼우기만 하고 다시 켜지 않음
  function onQuit() {
    if (prepared && !installing) { installing = true; spawnInstaller(false); }
  }

  function start() {
    fs.mkdirSync(dir, { recursive: true });
    cleanupOld();
    if (!packaged) return;
    timers.push(setTimeout(() => check(true), Number(process.env.MC_UPDATE_FIRST_MS) || FIRST_CHECK_MS));
    timers.push(setInterval(() => check(false), CHECK_EVERY_MS));
  }

  return { start, onQuit, status: () => ({ ...st }), dispose: () => timers.forEach((t) => { clearTimeout(t); clearInterval(t); }) };
}

module.exports = { create, cmpVer };

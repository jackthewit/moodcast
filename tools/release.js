'use strict';

// 배포 — 맥(arm64)·윈도우(x64)용을 만들고 GitHub 릴리스에 올린다.
// 설치된 앱들은 latest.json을 보고 알아서 새 버전을 받아 반영한다(updater.js).
//
//   npm run release -- patch "고친 내용"      1.6.0 → 1.6.1
//   npm run release -- minor "새 기능"         1.6.0 → 1.7.0
//   npm run release -- 2.0.0 "큰 개편"
// 선택:
//   --no-bump                 버전 올리지 않고 지금 버전으로
//   --local <폴더> --base-url <주소>   GitHub 대신 폴더에 만들기(업데이트 시험용, 맥 zip만)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const REPO = 'jackthewit/moodcast';
const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith('--') && !['--local', '--base-url'].includes(args[i - 1]));
const bump = flag('--no-bump') ? null : (positional[0] || 'patch');
const notes = (flag('--no-bump') ? positional[0] : positional[1]) || '';
const local = opt('--local');
const baseUrl = opt('--base-url');

const run = (cmd, a) => execFileSync(cmd, a, { cwd: ROOT, stdio: 'inherit' });
const out = (cmd, a) => execFileSync(cmd, a, { cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const die = (m) => { console.error(`\n✖ ${m}`); process.exit(1); };
const sha512 = (f) => crypto.createHash('sha512').update(fs.readFileSync(f)).digest('base64');

function nextVersion(cur, how) {
  if (/^\d+\.\d+\.\d+$/.test(how)) return how;
  const [a, b, c] = cur.split('.').map(Number);
  if (how === 'major') return `${a + 1}.0.0`;
  if (how === 'minor') return `${a}.${b + 1}.0`;
  if (how === 'patch') return `${a}.${b}.${c + 1}`;
  die(`버전 올리는 방법을 모르겠어요: ${how} (patch·minor·major 또는 1.2.3)`);
  return cur;
}

(async () => {
  const pkg = JSON.parse(fs.readFileSync(PKG, 'utf-8'));
  const cur = pkg.version;
  const ver = flag('--no-bump') ? cur : nextVersion(cur, bump);
  console.log(`\n▶ MoodCast ${cur} → ${ver} 배포${local ? ` · 로컬: ${local}` : ` · GitHub: ${REPO}`}`);

  if (!local) {
    try { out('gh', ['auth', 'status']); } catch (_) { die('GitHub 로그인이 필요해요: gh auth login'); }
    if (out('git', ['status', '--porcelain'])) die('커밋하지 않은 변경이 있어요. 먼저 커밋하세요.');
  }
  if (ver !== cur) { pkg.version = ver; fs.writeFileSync(PKG, `${JSON.stringify(pkg, null, 2)}\n`); }

  const distDir = path.join(ROOT, 'dist');
  fs.rmSync(distDir, { recursive: true, force: true });
  const files = {};
  const assets = [];

  console.log('\n▶ 만들기: 맥 (arm64)');
  run('npx', ['electron-builder', '--mac', ...(local ? ['zip'] : []), '--arm64']);
  const macZip = path.join(distDir, `MoodCast-${ver}-arm64.zip`);
  if (!fs.existsSync(macZip)) die(`만든 파일이 없어요: ${path.basename(macZip)}`);
  files['darwin-arm64'] = {
    url: local ? `${baseUrl.replace(/\/$/, '')}/${path.basename(macZip)}` : `https://github.com/${REPO}/releases/download/v${ver}/${path.basename(macZip)}`,
    sha512: sha512(macZip), size: fs.statSync(macZip).size,
  };
  assets.push(macZip);
  const dmg = path.join(distDir, `MoodCast-${ver}-arm64.dmg`);
  if (fs.existsSync(dmg)) assets.push(dmg);

  if (!local) {
    console.log('\n▶ 만들기: 윈도우 (x64)');
    run('npx', ['electron-builder', '--win', '--x64']);
    const setup = path.join(distDir, `MoodCast-Setup-${ver}.exe`);
    if (!fs.existsSync(setup)) die(`만든 파일이 없어요: ${path.basename(setup)}`);
    files['win32-x64'] = {
      url: `https://github.com/${REPO}/releases/download/v${ver}/${path.basename(setup)}`,
      sha512: sha512(setup), size: fs.statSync(setup).size,
    };
    assets.push(setup);
    const portable = path.join(distDir, `MoodCast-${ver}-portable.exe`);
    if (fs.existsSync(portable)) assets.push(portable);
  }

  const latestPath = path.join(distDir, 'latest.json');
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: ver, date: new Date().toISOString(), notes, files }, null, 2)}\n`);
  assets.push(latestPath);

  if (local) {
    fs.mkdirSync(local, { recursive: true });
    for (const a of assets) fs.copyFileSync(a, path.join(local, path.basename(a)));
    console.log(`\n✔ 로컬 배포 완료: ${local}`);
    return;
  }

  if (ver !== cur) run('git', ['commit', '-am', `배포 ${ver}${notes ? ` — ${notes}` : ''}\n\nCo-Authored-By: Claude Fable 5 <noreply@anthropic.com>`]);
  run('git', ['push', 'origin', 'main']);
  console.log('\n▶ GitHub에 올리는 중');
  run('gh', ['release', 'create', `v${ver}`, ...assets, '--repo', REPO, '--title', `MoodCast ${ver}`, '--notes', notes || `버전 ${ver}`]);
  console.log(`\n✔ 배포 완료: https://github.com/${REPO}/releases/tag/v${ver}\n  설치된 앱을 껐다 켜면 알아서 업데이트됩니다(켜 둔 컴퓨터는 6시간 안에 확인).`);
})().catch((e) => die(e && e.message));

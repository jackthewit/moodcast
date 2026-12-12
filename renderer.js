/* MoodCast — 패션쇼 진행용 영상+음향 올인원 플레이어
 * 음향 엔진은 SoundCast에서 검증된 3중 방어(세대 토큰 + 디바운스 + 전역 추적)를 그대로 이식.
 * 영상 전환도 같은 토큰 방식으로 중복 전환을 막는다.
 */
import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';
try {
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
} catch {}

const MIN_GAIN = 0.0001;
const DEFAULT_FADE_IN = 0.3;
const DEFAULT_FADE_OUT = 0.5;
const CROSSFADE_SOUND = 0.5; // 다른 곡 시작 시 기존 곡 페이드아웃
const CROSSFADE_VIDEO = 1.0; // 영상 디졸브 전환
const CROSSFADE_PAGE = 0.25; // PPT 페이지 전환
const DUCK_FADE = 0.5; // 영상 소리 ↔ 음향 덕킹 페이드

// ── 오디오 그래프 ─────────────────────────────────────
const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
const masterGain = audioCtx.createGain();
masterGain.connect(audioCtx.destination);
// 영상 소리 게인 — 영상에 오디오 트랙이 있을 때만 자동으로 켜진다
const videoGain = audioCtx.createGain();
videoGain.gain.value = MIN_GAIN;
videoGain.connect(masterGain);

function fadeTo(gainNode, target, duration) {
  const now = audioCtx.currentTime;
  const g = gainNode.gain;
  g.cancelScheduledValues(now);
  const cur = Math.max(MIN_GAIN, g.value);
  g.setValueAtTime(cur, now);
  const tgt = Math.max(MIN_GAIN, target);
  if (duration <= 0.02) g.setValueAtTime(tgt, now);
  else g.exponentialRampToValueAtTime(tgt, now + duration); // 지수 램프 = 자연스러운 페이드
}

// ══════════════════════════════════════════════════════
// 음향 패널 (SoundCast 엔진 이식)
// ══════════════════════════════════════════════════════
let sounds = []; // {id, kind:'bundled'|'file', path, name, category, memo, loop, fadeIn, fadeOut, duration, missing, rt:{status,position}}
let selectedSoundId = null;
let nextSoundId = 1;
let masterVolume = 1.0;

let inst = null; // 현재 재생 인스턴스 {snd, audio, fadeGain, state, raf, stopTimer, startedAt, startFrom}
let playToken = 0; // 세대 토큰 — 최신 재생 요청만 살아남는다
const allInstances = new Set(); // 전역 추적 — 전체 정지가 전부 정리

function getSound(id) { return sounds.find(s => s.id === id); }

async function playSound(snd, fromTime) {
  if (audioCtx.state === 'suspended') audioCtx.resume();
  if (snd.missing) return;

  // 더블클릭 연타 등 같은 요청 400ms 디바운스
  if (inst && inst.snd.id === snd.id && inst.state !== 'out'
      && performance.now() - inst.startedAt < 400
      && Math.abs(inst.startFrom - fromTime) < 0.05) {
    return;
  }

  const token = ++playToken;

  const audio = new Audio(window.api.fileURL(snd.path));
  audio.preload = 'auto';

  await new Promise((resolve, reject) => {
    audio.addEventListener('loadedmetadata', resolve, { once: true });
    audio.addEventListener('error', reject, { once: true });
  }).catch(() => {
    snd.missing = true;
    renderSoundList();
    return null;
  });
  if (snd.missing) return;

  // 대기 중 더 새 요청이 왔으면 이 요청은 소리 내지 않고 폐기
  if (token !== playToken) {
    try { audio.src = ''; } catch {}
    return;
  }

  if (inst) retireInst(inst, CROSSFADE_SOUND);
  inst = null;

  if (snd.duration == null && isFinite(audio.duration)) snd.duration = audio.duration;

  audio.currentTime = Math.max(0, Math.min(fromTime, (audio.duration || Infinity) - 0.05));

  const srcNode = audioCtx.createMediaElementSource(audio);
  const fadeGain = audioCtx.createGain();
  fadeGain.gain.value = MIN_GAIN;
  srcNode.connect(fadeGain).connect(masterGain);

  const me = {
    snd, audio, fadeGain, state: 'in', raf: 0, stopTimer: 0,
    startedAt: performance.now(), startFrom: fromTime,
  };
  inst = me;
  allInstances.add(me);

  audio.addEventListener('ended', () => {
    if (inst !== me) return;
    if (snd.loop) {
      audio.currentTime = 0;
      audio.play().catch(() => {});
    } else {
      finishInst();
    }
  });

  await audio.play().catch(() => {});
  fadeTo(fadeGain, 1, snd.fadeIn);
  setTimeout(() => { if (inst === me && me.state === 'in') me.state = 'steady'; }, snd.fadeIn * 1000);

  snd.rt.status = 'playing';
  snd.rt.position = fromTime;
  renderSoundList();
  updateSoundGoButton();
  soundTick();
}

function retireInst(oldInst, fadeTime) {
  cancelAnimationFrame(oldInst.raf);
  clearTimeout(oldInst.stopTimer);
  const snd = oldInst.snd;
  if (snd.rt.status === 'playing') {
    snd.rt.position = oldInst.audio.currentTime;
    snd.rt.status = 'paused';
  }
  fadeTo(oldInst.fadeGain, MIN_GAIN, fadeTime);
  setTimeout(() => {
    try { oldInst.audio.pause(); oldInst.audio.src = ''; } catch {}
    allInstances.delete(oldInst);
  }, fadeTime * 1000 + 60);
}

function pauseInst() {
  if (!inst) return;
  const me = inst;
  const snd = me.snd;
  me.state = 'out';
  fadeTo(me.fadeGain, MIN_GAIN, snd.fadeOut);
  me.stopTimer = setTimeout(() => {
    if (inst !== me || me.state !== 'out') return;
    snd.rt.position = me.audio.currentTime;
    snd.rt.status = 'paused';
    destroyInst();
    renderSoundList();
    updateSoundGoButton();
    updateSoundStatus();
  }, snd.fadeOut * 1000 + 40);
}

function resumeFromFadeOut() {
  if (!inst || inst.state !== 'out') return;
  clearTimeout(inst.stopTimer);
  inst.state = 'in';
  fadeTo(inst.fadeGain, 1, inst.snd.fadeIn);
  inst.snd.rt.status = 'playing';
  renderSoundList();
  updateSoundGoButton();
}

function finishInst() {
  if (!inst) return;
  const snd = inst.snd;
  destroyInst();
  snd.rt.status = 'idle';
  snd.rt.position = 0;
  renderSoundList();
  updateSoundGoButton();
  updateSoundStatus();
}

function destroyInst() {
  if (!inst) return;
  cancelAnimationFrame(inst.raf);
  clearTimeout(inst.stopTimer);
  try { inst.audio.pause(); inst.audio.src = ''; } catch {}
  allInstances.delete(inst);
  inst = null;
}

function stopAllSounds(fadeTime = 1.0) {
  playToken++; // 준비 중인 재생 요청도 전부 무효화
  for (const i of [...allInstances]) {
    cancelAnimationFrame(i.raf);
    clearTimeout(i.stopTimer);
    fadeTo(i.fadeGain, MIN_GAIN, fadeTime);
    setTimeout(() => {
      try { i.audio.pause(); i.audio.src = ''; } catch {}
      allInstances.delete(i);
    }, fadeTime * 1000 + 60);
    i.snd.rt.status = 'idle';
    i.snd.rt.position = 0;
  }
  inst = null;
  renderSoundList();
  updateSoundGoButton();
  updateSoundStatus();
}

function soundTick() {
  if (!inst) return;
  const me = inst;
  const snd = me.snd;
  const t = me.audio.currentTime;
  const end = snd.duration;

  if (end != null && isFinite(end) && !snd.loop) {
    const fo = Math.min(snd.fadeOut, Math.max(0.05, end - 0.05));
    if ((me.state === 'steady' || me.state === 'in') && t >= end - fo) {
      me.state = 'autoout';
      fadeTo(me.fadeGain, MIN_GAIN, Math.max(0.05, end - t));
    }
    if (t >= end - 0.03) {
      finishInst();
      return;
    }
  }

  updateSoundProgress(snd, t);
  me.raf = requestAnimationFrame(soundTick);
}

function toggleSelectedSound() {
  const snd = getSound(selectedSoundId);
  if (!snd || snd.missing) return;
  if (inst && inst.snd.id === snd.id) {
    if (inst.state === 'out') resumeFromFadeOut();
    else pauseInst();
  } else {
    const from = snd.rt.status === 'paused' ? snd.rt.position : 0;
    playSound(snd, from);
  }
}

function restartSelectedSound() {
  const snd = getSound(selectedSoundId);
  if (!snd || snd.missing) return;
  playSound(snd, 0);
}

// ── 음향 리스트 UI ────────────────────────────────────
const slistEl = document.getElementById('slist');
const sProgEls = new Map(); // id -> {dot, prog, dur}

function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '-:--';
  sec = Math.max(0, sec);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec - m * 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function renderSoundList() {
  slistEl.innerHTML = '';
  sProgEls.clear();
  let lastCat = null;
  for (const snd of sounds) {
    const cat = snd.category || '내 파일';
    if (cat !== lastCat) {
      const h = document.createElement('div');
      h.className = 'cat-header';
      h.textContent = cat;
      slistEl.appendChild(h);
      lastCat = cat;
    }

    const row = document.createElement('div');
    row.className = 'row' + (snd.id === selectedSoundId ? ' selected' : '') + (snd.missing ? ' missing' : '');
    row.dataset.sid = snd.id;
    const statusCls = snd.missing ? '' : snd.rt.status === 'playing' ? 'playing' : snd.rt.status === 'paused' ? 'paused' : '';
    row.innerHTML = `
      <span class="status-dot ${statusCls}"></span>
      <span class="c-name"><span class="nm">${escapeHtml(snd.name)}</span>${snd.memo ? `<span class="memo">${escapeHtml(snd.memo)}</span>` : ''}</span>
      <span class="c-dur mono">${snd.duration != null ? fmtTime(snd.duration) : ''}</span>
      <div class="sprog"></div>
    `;
    const loopBtn = document.createElement('button');
    loopBtn.className = 'loop-btn' + (snd.loop ? ' on' : '');
    loopBtn.textContent = '🔁';
    loopBtn.title = snd.loop ? '반복 켜짐 (누르면 끔)' : '반복 꺼짐 (누르면 켬)';
    loopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      snd.loop = !snd.loop;
      renderSoundList();
      saveState();
    });
    row.insertBefore(loopBtn, row.querySelector('.c-dur'));

    row.addEventListener('click', () => {
      focusPanel('sound');
      if (snd.id === selectedSoundId) return;
      selectSound(snd.id);
    });
    row.addEventListener('dblclick', () => {
      focusPanel('sound');
      selectSound(snd.id);
      playSound(snd, 0);
    });
    slistEl.appendChild(row);
    sProgEls.set(snd.id, { dot: row.querySelector('.status-dot'), prog: row.querySelector('.sprog') });
  }
  updateSoundStatus();
}

function selectSound(id) {
  selectedSoundId = id;
  renderSoundList();
  updateSoundGoButton();
  const row = slistEl.querySelector(`.row[data-sid="${id}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

function moveSoundSelection(delta) {
  if (!sounds.length) return;
  const idx = sounds.findIndex(s => s.id === selectedSoundId);
  const nidx = idx < 0 ? 0 : Math.min(Math.max(idx + delta, 0), sounds.length - 1);
  selectSound(sounds[nidx].id);
}

const sNowEl = document.getElementById('sNow');
const sTimeCurEl = document.getElementById('sTimeCur');
const sTimeRemainEl = document.getElementById('sTimeRemain');

function updateSoundProgress(snd, t) {
  const els = sProgEls.get(snd.id);
  if (els && snd.duration) els.prog.style.width = `${(t / snd.duration) * 100}%`;
  sTimeCurEl.textContent = fmtTime(t);
  const remain = snd.duration != null ? snd.duration - t : null;
  sTimeRemainEl.textContent = fmtTime(remain);
  sTimeRemainEl.classList.toggle('warning', remain != null && remain < 10 && !snd.loop);
}

function updateSoundStatus() {
  if (inst) {
    sNowEl.textContent = `♪ ${inst.snd.name}${inst.snd.loop ? ' (반복)' : ''}`;
  } else {
    const sel = getSound(selectedSoundId);
    sNowEl.textContent = sel ? `선택: ${sel.name}` : '—';
    sTimeCurEl.textContent = '-:--';
    sTimeRemainEl.textContent = '-:--';
    sTimeRemainEl.classList.remove('warning');
  }
}

function updateSoundGoButton() {
  const btn = document.getElementById('btnGoSound');
  const playing = inst && inst.snd.id === selectedSoundId && inst.state !== 'out';
  btn.classList.toggle('playing', !!playing);
  btn.textContent = playing ? '⏸ 멈춤 (Enter)' : 'GO ▶ (Enter)';
}

async function addSoundFiles(paths) {
  const audioExt = /\.(mp3|wav|m4a|aac|ogg|flac|aiff?|aif)$/i;
  let added = false;
  for (const p of paths) {
    if (!audioExt.test(p)) continue;
    sounds.push({
      id: nextSoundId++, kind: 'file', path: p,
      name: window.api.basename(p), category: '내 파일', memo: '',
      loop: false, fadeIn: DEFAULT_FADE_IN, fadeOut: DEFAULT_FADE_OUT,
      duration: null, missing: false, rt: { status: 'idle', position: 0 },
    });
    added = true;
  }
  if (added) {
    renderSoundList();
    saveState();
    loadDurations();
  }
}

// 길이 정보를 백그라운드로 채운다 (표시에만 사용)
async function loadDurations() {
  for (const snd of sounds) {
    if (snd.duration != null || snd.missing) continue;
    await new Promise((resolve) => {
      const a = new Audio(window.api.fileURL(snd.path));
      a.preload = 'metadata';
      // 주의: 성공 뒤 a.src = ''로 비우면 error 이벤트가 떨어져
      // 멀쩡한 곡이 missing으로 바뀌는 사고가 난다 — settled로 한 번만 처리
      let settled = false;
      a.addEventListener('loadedmetadata', () => {
        if (settled) return;
        settled = true;
        if (isFinite(a.duration)) snd.duration = a.duration;
        resolve();
      }, { once: true });
      a.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        snd.missing = true;
        resolve();
      }, { once: true });
    });
  }
  renderSoundList();
}

// ══════════════════════════════════════════════════════
// 영상 / PPT 패널
// ══════════════════════════════════════════════════════
let visuals = []; // {id, path, name, kind:'video'|'pdf'|'ppt', loop, missing, pdfPath|null}
let selectedVisualId = null;
let visualView = 'list'; // 'list' | 'grid'(아이콘)
let liveVisualId = null;
let nextVisualId = 1;
let visualToken = 0; // 전환 세대 토큰 — 중복 전환 방지
let lastGoAt = 0;
let lastGoTarget = null;
let blackout = false;
let videoSoundOn = false;

// PPT/PDF 상태
const pdfDocs = new Map(); // visualId -> {doc, numPages}
const pageCache = new Map(); // `${visualId}:${page}` -> dataURL
let livePdf = null; // {visualId, page, numPages}

// 미리보기 레이어 (영상 2 + 이미지 2 교차 사용)
const pvVideos = [document.getElementById('pvA'), document.getElementById('pvB')];
const pvImages = [document.getElementById('piA'), document.getElementById('piB')];
const pvBlack = document.getElementById('pvBlack');
let pvVideoIdx = 0;
let pvImageIdx = 0;
let activeKind = null; // 'video' | 'image' | null

// 미리보기 영상 2개를 WebAudio에 연결 (영상 소리 → 선택한 출력 장치로)
for (const v of pvVideos) {
  v.muted = false;
  const src = audioCtx.createMediaElementSource(v);
  src.connect(videoGain);
}

function getVisual(id) { return visuals.find(v => v.id === id); }

function sendOutput(cmd) {
  window.api.sendOutputCmd(cmd);
}

// ── 영상 소리 ↔ 음향 자동 일시정지 ───────────────────
// 규칙: 영상에 오디오 트랙이 있으면 영상 소리를 켜고 음향(음악)을 페이드 일시정지,
//       무음 영상이면 음향과 영상이 같이 간다. 전환·종료 시 음악 자동 복귀.
const btnVideoSound = document.getElementById('btnVideoSound');
const duckNotice = document.getElementById('duckNotice');
let autoPausedSoundId = null; // 영상 소리 때문에 일시정지된 곡 (복귀 대상)

function setVideoSound(on) {
  videoSoundOn = on;
  if (on) {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    fadeTo(videoGain, 1, DUCK_FADE);
    // 재생 중인 음악은 페이드로 일시정지해 두고, 영상이 끝나면 그 위치부터 복귀
    if (inst && inst.state !== 'out') {
      autoPausedSoundId = inst.snd.id;
      pauseInst();
    }
  } else {
    fadeTo(videoGain, MIN_GAIN, DUCK_FADE);
    restoreMusicAfterVideo();
  }
  updateVideoSoundButton();
}

function restoreMusicAfterVideo() {
  if (autoPausedSoundId == null) return;
  const snd = getSound(autoPausedSoundId);
  autoPausedSoundId = null;
  // 운영자가 그새 다른 곡을 틀었다면 건드리지 않는다
  if (!snd || inst) return;
  if (snd.rt.status === 'paused') playSound(snd, snd.rt.position);
}

// 영상에 오디오 트랙이 있는지 감지 (재생이 시작된 뒤 디코딩된 오디오 바이트로 판단)
function detectVideoAudio(v, el, token, tries = 0) {
  setTimeout(() => {
    if (visualToken !== token || liveVisualId !== v.id) return;
    if (el.currentTime < 0.05 && tries < 5) {
      // 아직 재생이 시작 안 됨 → 조금 더 기다렸다가 재시도
      detectVideoAudio(v, el, token, tries + 1);
      return;
    }
    v.hasAudio = (el.webkitAudioDecodedByteCount || 0) > 0;
    setVideoSound(v.hasAudio);
  }, 600);
}

function updateVideoSoundButton() {
  const liveV = getVisual(liveVisualId);
  const isVideoLive = liveV && liveV.kind === 'video' && activeKind === 'video';
  if (!isVideoLive) {
    btnVideoSound.disabled = true;
    btnVideoSound.classList.remove('on');
    btnVideoSound.textContent = '🔇 영상 소리';
  } else if (liveV.hasAudio === false) {
    btnVideoSound.disabled = true;
    btnVideoSound.classList.remove('on');
    btnVideoSound.textContent = '🔇 음향 없는 영상';
  } else {
    btnVideoSound.disabled = false;
    btnVideoSound.classList.toggle('on', videoSoundOn);
    btnVideoSound.textContent = videoSoundOn ? '🔊 영상 소리 켜짐' : '🔇 영상 소리 꺼짐';
  }
  duckNotice.classList.toggle('hidden', !videoSoundOn);
}

btnVideoSound.addEventListener('click', () => setVideoSound(!videoSoundOn));

// ── 레이어 표시 도우미 ────────────────────────────────
function showPreviewVideo(url, loop) {
  const next = pvVideos[1 - pvVideoIdx];
  const cur = pvVideos[pvVideoIdx];
  next.src = url;
  next.loop = loop;
  next.currentTime = 0;
  next.play().catch(() => {});
  next.classList.add('show');
  cur.classList.remove('show');
  for (const im of pvImages) im.classList.remove('show');
  // 이전 영상은 페이드가 끝난 뒤 완전히 정지 (리소스·소리 누수 방지)
  // 반드시 "그때도 숨겨져 있는" 레이어만 정리 — 그새 새 영상이 틀어진 레이어를 지우면 검은 화면이 됨
  setTimeout(() => {
    if (!cur.classList.contains('show')) { try { cur.pause(); cur.removeAttribute('src'); cur.load(); } catch {} }
  }, CROSSFADE_VIDEO * 1000 + 100);
  pvVideoIdx = 1 - pvVideoIdx;
  activeKind = 'video';
  document.getElementById('previewHint').classList.add('hidden');
  return next;
}

function showPreviewImage(dataURL, fast) {
  const next = pvImages[1 - pvImageIdx];
  const cur = pvImages[pvImageIdx];
  next.style.transitionDuration = fast ? `${CROSSFADE_PAGE}s` : '1s';
  cur.style.transitionDuration = fast ? `${CROSSFADE_PAGE}s` : '1s';
  next.src = dataURL;
  next.classList.add('show');
  cur.classList.remove('show');
  if (activeKind === 'video') {
    for (const v of pvVideos) {
      v.classList.remove('show');
      setTimeout(() => {
        if (!v.classList.contains('show')) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch {} }
      }, 1100);
    }
  }
  pvImageIdx = 1 - pvImageIdx;
  activeKind = 'image';
  document.getElementById('previewHint').classList.add('hidden');
}

function clearPreviewToBlack() {
  for (const v of pvVideos) {
    v.classList.remove('show');
    setTimeout(() => {
      if (!v.classList.contains('show')) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch {} }
    }, 1100);
  }
  for (const im of pvImages) im.classList.remove('show');
  activeKind = null;
}

// ── PDF 렌더링 ────────────────────────────────────────
async function ensurePdfDoc(v) {
  if (pdfDocs.has(v.id)) return pdfDocs.get(v.id);
  let pdfPath = v.kind === 'pdf' ? v.path : v.pdfPath;
  if (!pdfPath) {
    const res = await window.api.convertPpt(v.path);
    if (!res.ok) throw new Error(res.error);
    v.pdfPath = pdfPath = res.pdf;
    saveState();
  }
  const buf = await window.api.readFile(pdfPath);
  const doc = await pdfjsLib.getDocument({ data: buf }).promise;
  const entry = { doc, numPages: doc.numPages };
  pdfDocs.set(v.id, entry);
  return entry;
}

async function renderPdfPage(v, pageNum) {
  const key = `${v.id}:${pageNum}`;
  if (pageCache.has(key)) return pageCache.get(key);
  const { doc } = await ensurePdfDoc(v);
  const page = await doc.getPage(pageNum);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = 1920 / vp1.width;
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const dataURL = canvas.toDataURL('image/png');
  pageCache.set(key, dataURL);
  return dataURL;
}

function prerenderAdjacent(v, pageNum, numPages) {
  for (const p of [pageNum + 1, pageNum - 1]) {
    if (p >= 1 && p <= numPages) renderPdfPage(v, p).catch(() => {});
  }
}

// ── 전환 (Enter) ──────────────────────────────────────
async function goVisual(v) {
  if (!v || v.missing) return;

  // 같은 대상 연타 디바운스 (400ms)
  const now = performance.now();
  if (lastGoTarget === v.id && now - lastGoAt < 400) return;
  lastGoAt = now;
  lastGoTarget = v.id;

  // 이미 송출 중인 영상/문서를 다시 Enter → 무시 (행사 중 실수로 처음부터 다시 나가는 사고 방지)
  // 단, 영상 레이어가 실제로 살아 있을 때만 — 어떤 이유로든 화면이 꺼져 있으면 다시 틀 수 있어야 함
  const liveHealthy = activeKind !== 'video'
    || pvVideos.some((el) => el.classList.contains('show') && el.getAttribute('src'));
  if (liveVisualId === v.id && activeKind != null && liveHealthy) return;

  const token = ++visualToken;

  if (v.kind === 'video') {
    const url = window.api.fileURL(v.path);
    // 재생 가능 여부를 먼저 확인 (깨진 파일이 화면을 덮는 사고 방지)
    const ok = await new Promise((resolve) => {
      const probe = document.createElement('video');
      probe.preload = 'metadata';
      probe.src = url;
      probe.addEventListener('loadedmetadata', () => resolve(true), { once: true });
      probe.addEventListener('error', () => resolve(false), { once: true });
    });
    if (token !== visualToken) return; // 대기 중 더 새 전환이 시작됨 → 폐기
    if (!ok) {
      v.missing = true;
      renderVisualList();
      return;
    }
    livePdf = null;
    liveVisualId = v.id;
    const shownEl = showPreviewVideo(url, v.loop);
    sendOutput({ kind: 'video', url, loop: v.loop, fade: CROSSFADE_VIDEO });
    setBlackout(false, true);
    // 영상 소리 자동 결정: 오디오 트랙 있으면 켜고 음악 일시정지, 없으면 음악 유지
    if (v.hasAudio === true) setVideoSound(true);
    else if (v.hasAudio === false) setVideoSound(false);
    else {
      // 아직 모름: 영상 소리는 꺼 두되 음악은 건드리지 않고, 감지 후 결정
      videoSoundOn = false;
      fadeTo(videoGain, MIN_GAIN, DUCK_FADE);
      updateVideoSoundButton();
      detectVideoAudio(v, shownEl, token);
    }
  } else {
    // pdf / ppt
    let dataURL, numPages, startPage;
    try {
      const entry = await ensurePdfDoc(v);
      numPages = entry.numPages;
      // 마지막으로 보던 페이지 유지 (영상에 갔다 돌아와도 이어서)
      startPage = Math.min(Math.max(v.lastPage || 1, 1), numPages);
      dataURL = await renderPdfPage(v, startPage);
    } catch (err) {
      if (token === visualToken) alert(String(err.message || err));
      return;
    }
    if (token !== visualToken) return;
    setVideoSound(false);
    liveVisualId = v.id;
    livePdf = { visualId: v.id, page: startPage, numPages };
    showPreviewImage(dataURL, false);
    sendOutput({ kind: 'image', dataURL, fade: CROSSFADE_VIDEO });
    setBlackout(false, true);
    prerenderAdjacent(v, startPage, numPages);
  }

  renderVisualList();
  updatePptNav();
  updateVideoSoundButton();
  updateLiveBadge();
}

async function changePage(delta) {
  if (!livePdf) return;
  const v = getVisual(livePdf.visualId);
  if (!v) return;
  const target = Math.min(Math.max(livePdf.page + delta, 1), livePdf.numPages);
  if (target === livePdf.page) return;
  const token = ++visualToken;
  let dataURL;
  try {
    dataURL = await renderPdfPage(v, target);
  } catch { return; }
  if (token !== visualToken || !livePdf || livePdf.visualId !== v.id) return;
  livePdf.page = target;
  v.lastPage = target;
  saveState();
  showPreviewImage(dataURL, true);
  sendOutput({ kind: 'image', dataURL, fade: CROSSFADE_PAGE });
  updatePptNav();
  prerenderAdjacent(v, target, livePdf.numPages);
}

function setBlackout(on, skipIfSame) {
  if (skipIfSame && blackout === on) return;
  blackout = on;
  pvBlack.classList.toggle('show', on);
  sendOutput({ kind: 'blackout', on, fade: 0.6 });
  document.getElementById('btnBlack').classList.toggle('on', on);
}

// 영상(반복 꺼짐)이 끝났을 때: 검은 화면으로, 영상 소리 자동 해제 → 음향 복귀
for (const v of pvVideos) {
  v.addEventListener('ended', () => {
    if (v.loop) return;
    if (!v.classList.contains('show')) return;
    setVideoSound(false);
    liveVisualId = null;
    livePdf = null;
    clearPreviewToBlack();
    sendOutput({ kind: 'clear', fade: 1.0 });
    renderVisualList();
    updatePptNav();
    updateVideoSoundButton();
    updateLiveBadge();
  });
}

// ── 영상 리스트 UI ────────────────────────────────────
const vlistEl = document.getElementById('vlist');
const vEmptyEl = document.getElementById('vEmpty');

const KIND_ICON = { video: '🎞', pdf: '📄', ppt: '📊' };

// ── 폴더 (이동식이 아니라 한 화면에 전부 보이는 구역) ──
let folders = [];        // [{ id, name }]
let nextFolderId = 1;
const DEFAULT_FOLDERS = ['로고', '배경', 'PPT'];
function ensureDefaultFolders() {
  if (!folders.length) folders = DEFAULT_FOLDERS.map((name) => ({ id: nextFolderId++, name }));
}
function folderByName(name) { return folders.find((f) => f.name === name); }
function defaultFolderFor(v) {
  // 이름·종류로 기본 폴더 추정: 문서 → PPT, 이름에 「로고」 → 로고, 그 외 영상 → 배경
  if (v.kind !== 'video') return folderByName('PPT') || folders[folders.length - 1];
  // 맥 파일 이름은 자모 분해형(NFD)일 수 있어 비교 전에 정규화
  const n = String(v.name || '').normalize('NFC');
  if (/로고|logo/i.test(n)) return folderByName('로고') || folders[0];
  return folderByName('배경') || folders[0];
}
function assignFolder(v) {
  if (!folders.some((f) => f.id === v.folderId)) v.folderId = defaultFolderFor(v).id;
}
function displayOrderedVisuals() {
  const out = [];
  for (const f of folders) out.push(...visuals.filter((v) => v.folderId === f.id));
  return out;
}

// ── 끌어다 놓기: 폴더 간 이동·순서 바꾸기 ─────────────
let dragVid = null;
function clearDropMarks() {
  for (const el of vlistEl.querySelectorAll('.drop-before, .drop-after, .drop-into')) {
    el.classList.remove('drop-before', 'drop-after', 'drop-into');
  }
}
function wireItemDrag(el, v) {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    dragVid = v.id;
    e.dataTransfer.setData('text/moodcast-vid', String(v.id));
    e.dataTransfer.effectAllowed = 'move';
  });
  el.addEventListener('dragend', () => { dragVid = null; clearDropMarks(); });
  el.addEventListener('dragover', (e) => {
    if (dragVid == null || dragVid === v.id) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const r = el.getBoundingClientRect();
    const before = visualView === 'grid'
      ? (e.clientX - r.left) < r.width / 2
      : (e.clientY - r.top) < r.height / 2;
    el.classList.toggle('drop-before', before);
    el.classList.toggle('drop-after', !before);
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-before', 'drop-after'));
  el.addEventListener('drop', (e) => {
    if (dragVid == null) return;
    e.preventDefault();
    e.stopPropagation();
    const before = el.classList.contains('drop-before');
    clearDropMarks();
    moveVisualBeside(dragVid, v, before);
    dragVid = null;
  });
}
function wireFolderDrop(el, folder) {
  el.addEventListener('dragover', (e) => {
    if (dragVid == null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('drop-into');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-into'));
  el.addEventListener('drop', (e) => {
    if (dragVid == null) return;
    e.preventDefault();
    e.stopPropagation();
    clearDropMarks();
    moveVisualToFolderEnd(dragVid, folder);
    dragVid = null;
  });
}
function moveVisualBeside(srcId, target, before) {
  const src = getVisual(srcId);
  if (!src || src.id === target.id) return;
  visuals.splice(visuals.indexOf(src), 1);
  let idx = visuals.indexOf(target);
  if (!before) idx++;
  visuals.splice(idx, 0, src);
  src.folderId = target.folderId;
  renderVisualList();
  saveState();
}
function moveVisualToFolderEnd(srcId, folder) {
  const src = getVisual(srcId);
  if (!src) return;
  visuals.splice(visuals.indexOf(src), 1);
  const items = visuals.filter((v) => v.folderId === folder.id);
  const last = items[items.length - 1];
  const idx = last ? visuals.indexOf(last) + 1 : visuals.length;
  visuals.splice(idx, 0, src);
  src.folderId = folder.id;
  renderVisualList();
  saveState();
}

// ── 우클릭 메뉴: 폴더로 이동 ──────────────────────────
let ctxEl = null;
function closeCtxMenu() { if (ctxEl) { ctxEl.remove(); ctxEl = null; } }
window.addEventListener('mousedown', (e) => { if (ctxEl && !ctxEl.contains(e.target)) closeCtxMenu(); });
function showMoveMenu(v, x, y) {
  closeCtxMenu();
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx-menu';
  const title = document.createElement('div');
  title.className = 'ctx-title';
  title.textContent = v.name;
  ctxEl.appendChild(title);
  for (const f of folders) {
    const it = document.createElement('div');
    it.className = 'ctx-item' + (v.folderId === f.id ? ' on' : '');
    it.textContent = `📁 ${f.name}${v.folderId === f.id ? '  ✓' : ''}`;
    it.addEventListener('click', () => {
      v.folderId = f.id;
      closeCtxMenu();
      renderVisualList();
      saveState();
    });
    ctxEl.appendChild(it);
  }
  document.body.appendChild(ctxEl);
  placeCtxMenu(x, y);
}
function placeCtxMenu(x, y) {
  const r = ctxEl.getBoundingClientRect();
  ctxEl.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  ctxEl.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
}

// 폴더 머리 우클릭: 이름 바꾸기 / (비어 있으면) 삭제
function showFolderMenu(f, x, y) {
  closeCtxMenu();
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx-menu';
  const title = document.createElement('div');
  title.className = 'ctx-title';
  title.textContent = `📁 ${f.name}`;
  ctxEl.appendChild(title);

  const ren = document.createElement('div');
  ren.className = 'ctx-item';
  ren.textContent = '✏️ 이름 바꾸기';
  ren.addEventListener('click', async () => {
    closeCtxMenu();
    const name = await askText('폴더 이름', f.name);
    if (!name || name === f.name) return;
    if (folderByName(name)) { alert('같은 이름의 폴더가 이미 있습니다.'); return; }
    f.name = name;
    renderVisualList();
    saveState();
  });
  ctxEl.appendChild(ren);

  const del = document.createElement('div');
  del.className = 'ctx-item';
  del.textContent = '🗑 폴더 삭제';
  del.addEventListener('click', () => {
    closeCtxMenu();
    if (visuals.some((v) => v.folderId === f.id)) { alert('비어 있는 폴더만 삭제할 수 있습니다.\n안의 항목을 먼저 다른 폴더로 옮겨 주세요.'); return; }
    if (folders.length <= 1) { alert('폴더는 최소 1개 있어야 합니다.'); return; }
    folders = folders.filter((x) => x.id !== f.id);
    renderVisualList();
    saveState();
  });
  ctxEl.appendChild(del);

  document.body.appendChild(ctxEl);
  placeCtxMenu(x, y);
}

// ── 이름 입력 창 (Electron은 window.prompt 미지원) ────
function askText(label, initial) {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'modal-ov';
    ov.innerHTML = `<div class="modal"><div class="m-label"></div><input class="m-input" type="text" maxlength="20"/><div class="m-btns"><button class="m-cancel">취소</button><button class="m-ok primary">확인</button></div></div>`;
    ov.querySelector('.m-label').textContent = label;
    const input = ov.querySelector('.m-input');
    if (initial) { input.value = initial; setTimeout(() => input.select(), 0); }
    const done = (val) => { ov.remove(); resolve(val); };
    ov.querySelector('.m-ok').addEventListener('click', () => done(input.value.trim()));
    ov.querySelector('.m-cancel').addEventListener('click', () => done(null));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') done(input.value.trim());
      else if (e.key === 'Escape') done(null);
      e.stopPropagation();
    });
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) done(null); });
    document.body.appendChild(ov);
    input.focus();
  });
}

// ── 썸네일 (아이콘 보기용) ────────────────────────────
const thumbCache = new Map();   // visual.id → dataURL | null(실패)
const thumbPending = new Set();
function requestThumb(v) {
  if (v.missing || thumbCache.has(v.id) || thumbPending.has(v.id)) return;
  thumbPending.add(v.id);
  makeThumb(v).then((url) => {
    thumbPending.delete(v.id);
    thumbCache.set(v.id, url || null);
    if (!url) return;
    const img = vlistEl.querySelector(`.vtile[data-vid="${v.id}"] img.thumb`);
    if (img) { img.src = url; img.classList.add('ready'); }
  }).catch(() => { thumbPending.delete(v.id); thumbCache.set(v.id, null); });
}
async function makeThumb(v) {
  if (v.kind === 'video') return makeVideoThumb(v);
  const { doc } = await ensurePdfDoc(v);
  const page = await doc.getPage(1);
  const vp1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: 240 / vp1.width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width);
  c.height = Math.round(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return c.toDataURL('image/jpeg', 0.72);
}
function makeVideoThumb(v) {
  return new Promise((resolve) => {
    const el = document.createElement('video');
    el.muted = true;
    el.preload = 'auto';
    el.src = window.api.fileURL(v.path);
    const done = (url) => { try { el.removeAttribute('src'); el.load(); } catch {} resolve(url); };
    el.addEventListener('error', () => done(null), { once: true });
    el.addEventListener('loadedmetadata', () => {
      try { el.currentTime = Math.min(1, (el.duration || 2) / 2); } catch { done(null); }
    }, { once: true });
    el.addEventListener('seeked', () => {
      try {
        const w = 240;
        const h = Math.max(2, Math.round(w * el.videoHeight / Math.max(1, el.videoWidth)));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(el, 0, 0, w, h);
        done(c.toDataURL('image/jpeg', 0.72));
      } catch { done(null); }
    }, { once: true });
    setTimeout(() => done(null), 8000);
  });
}

function makeLoopBtn(v) {
  const loopBtn = document.createElement('button');
  loopBtn.className = 'loop-btn' + (v.loop ? ' on' : '');
  loopBtn.textContent = '🔁';
  loopBtn.title = v.loop ? '반복 켜짐 (누르면 끔)' : '반복 꺼짐 (누르면 켬)';
  loopBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    v.loop = !v.loop;
    // 지금 송출 중이면 즉시 반영
    if (v.id === liveVisualId && activeKind === 'video') {
      for (const pv of pvVideos) if (pv.classList.contains('show')) pv.loop = v.loop;
      sendOutput({ kind: 'setloop', loop: v.loop });
    }
    renderVisualList();
    saveState();
  });
  return loopBtn;
}

function renderVisualList() {
  vEmptyEl.classList.toggle('hidden', visuals.length > 0);
  vlistEl.innerHTML = '';
  let num = 0;
  for (const f of folders) {
    const items = visuals.filter((v) => v.folderId === f.id);
    const head = document.createElement('div');
    head.className = 'cat-header';
    head.textContent = `📁 ${f.name}` + (items.length ? ` (${items.length})` : '');
    head.title = '우클릭: 이름 바꾸기 · 삭제 / 항목을 끌어다 놓으면 이 폴더로 이동';
    head.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showFolderMenu(f, e.clientX, e.clientY);
    });
    wireFolderDrop(head, f);
    vlistEl.appendChild(head);
    if (!items.length) continue;

    if (visualView === 'grid') {
      const grid = document.createElement('div');
      grid.className = 'vgrid';
      wireFolderDrop(grid, f);
      for (const v of items) {
        num++;
        const tile = document.createElement('div');
        tile.className = 'vtile' + (v.id === selectedVisualId ? ' selected' : '')
          + (v.id === liveVisualId ? ' live' : '') + (v.missing ? ' missing' : '');
        tile.dataset.vid = v.id;
        const thumb = document.createElement('div');
        thumb.className = 'tthumb';
        const cached = thumbCache.get(v.id);
        if (cached) {
          const img = document.createElement('img');
          img.className = 'thumb ready';
          img.alt = '';
          img.src = cached;
          thumb.appendChild(img);
        } else if (!v.missing && cached !== null) {
          const img = document.createElement('img');
          img.className = 'thumb';
          img.alt = '';
          thumb.appendChild(img);
          const icon = document.createElement('span');
          icon.className = 'ticon';
          icon.textContent = KIND_ICON[v.kind] || '🎞';
          thumb.appendChild(icon);
          requestThumb(v);
        } else {
          const icon = document.createElement('span');
          icon.className = 'ticon';
          icon.textContent = KIND_ICON[v.kind] || '🎞';
          thumb.appendChild(icon);
        }
        if (v.id === liveVisualId) {
          const badge = document.createElement('span');
          badge.className = 'tlive';
          badge.textContent = 'LIVE';
          thumb.appendChild(badge);
        }
        if (v.kind === 'video') thumb.appendChild(makeLoopBtn(v));
        tile.appendChild(thumb);
        const nm = document.createElement('div');
        nm.className = 'tname';
        nm.textContent = v.missing ? `${v.name} (파일 없음)` : v.name;
        nm.title = v.name;
        tile.appendChild(nm);
        tile.title = `${v.name}\n우클릭: 폴더 이동 · 끌어서 이동/순서 바꾸기`;
        wireItemDrag(tile, v);
        tile.addEventListener('click', () => { focusPanel('visual'); selectVisual(v.id); });
        tile.addEventListener('dblclick', () => { focusPanel('visual'); selectVisual(v.id); goVisual(v); });
        tile.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          focusPanel('visual'); selectVisual(v.id);
          showMoveMenu(v, e.clientX, e.clientY);
        });
        grid.appendChild(tile);
      }
      vlistEl.appendChild(grid);
    } else {
      for (const v of items) {
        num++;
        const row = document.createElement('div');
        row.className = 'row' + (v.id === selectedVisualId ? ' selected' : '')
          + (v.id === liveVisualId ? ' live' : '') + (v.missing ? ' missing' : '');
        row.dataset.vid = v.id;
        row.innerHTML = `
          <span class="c-num mono">${num}</span>
          <span class="c-icon">${KIND_ICON[v.kind] || '🎞'}</span>
          <span class="c-name"><span class="nm">${escapeHtml(v.name)}</span>${v.missing ? '<span class="memo">파일을 찾을 수 없습니다</span>' : ''}</span>
        `;
        if (v.id === liveVisualId) {
          const badge = document.createElement('span');
          badge.className = 'c-live';
          badge.textContent = 'LIVE';
          row.appendChild(badge);
        }
        if (v.kind === 'video') row.appendChild(makeLoopBtn(v));
        row.title = '우클릭: 폴더 이동 · 끌어서 이동/순서 바꾸기';
        wireItemDrag(row, v);
        row.addEventListener('click', () => { focusPanel('visual'); selectVisual(v.id); });
        row.addEventListener('dblclick', () => { focusPanel('visual'); selectVisual(v.id); goVisual(v); });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          focusPanel('visual'); selectVisual(v.id);
          showMoveMenu(v, e.clientX, e.clientY);
        });
        vlistEl.appendChild(row);
      }
    }
  }
}

function selectVisual(id) {
  selectedVisualId = id;
  renderVisualList();
  const el = vlistEl.querySelector(`[data-vid="${id}"]`);
  if (el) el.scrollIntoView({ block: 'nearest' });
  updatePptStrip();
}

function moveVisualSelection(delta) {
  if (!visuals.length) return;
  const order = displayOrderedVisuals();
  const idx = order.findIndex(v => v.id === selectedVisualId);
  const nidx = idx < 0 ? 0 : Math.min(Math.max(idx + delta, 0), order.length - 1);
  selectVisual(order[nidx].id);
}

async function addVisualFiles(paths) {
  const videoExt = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
  const pdfExt = /\.pdf$/i;
  const pptExt = /\.(ppt|pptx)$/i;
  let firstNew = null;
  for (const p of paths) {
    let kind = null;
    if (videoExt.test(p)) kind = 'video';
    else if (pdfExt.test(p)) kind = 'pdf';
    else if (pptExt.test(p)) kind = 'ppt';
    if (!kind) continue;
    const v = {
      id: nextVisualId++, path: p, name: window.api.basename(p).normalize('NFC'),
      kind, loop: kind === 'video', missing: false, pdfPath: null,
    };
    assignFolder(v);
    visuals.push(v);
    if (!firstNew) firstNew = v.id;
    // PPT는 추가 즉시 변환 시도 (행사 직전에 변환 실패를 미리 알 수 있게)
    if (kind === 'ppt') {
      window.api.convertPpt(p).then(res => {
        if (res.ok) { v.pdfPath = res.pdf; saveState(); }
        else alert(`「${v.name}」\n${res.error}`);
      });
    }
  }
  if (firstNew && selectedVisualId == null) selectVisual(firstNew);
  renderVisualList();
  saveState();
}

function deleteSelectedVisual() {
  const idx = visuals.findIndex(v => v.id === selectedVisualId);
  if (idx < 0) return;
  const v = visuals[idx];
  // 송출 중인 소스를 지워도 화면은 유지 (사고 방지) — 목록에서만 제거
  visuals.splice(idx, 1);
  pdfDocs.delete(v.id);
  const next = visuals[Math.min(idx, visuals.length - 1)];
  selectedVisualId = next ? next.id : null;
  renderVisualList();
  saveState();
}

function deleteSelectedSound() {
  const idx = sounds.findIndex(s => s.id === selectedSoundId);
  if (idx < 0) return;
  const snd = sounds[idx];
  if (snd.kind === 'bundled') return; // 내장 음원은 삭제 불가
  if (inst && inst.snd.id === snd.id) { retireInst(inst, 0.3); inst = null; }
  sounds.splice(idx, 1);
  const next = sounds[Math.min(idx, sounds.length - 1)];
  selectedSoundId = next ? next.id : null;
  renderSoundList();
  updateSoundGoButton();
  saveState();
}

// ── 상단 뱃지/내비 ────────────────────────────────────
function updateLiveBadge() {
  document.getElementById('liveBadge').classList.toggle('hidden', liveVisualId == null);
}

function updatePptNav() {
  const prev = document.getElementById('btnPrevPage');
  const next = document.getElementById('btnNextPage');
  const badge = document.getElementById('pptBadge');
  if (livePdf) {
    prev.disabled = livePdf.page <= 1;
    next.disabled = livePdf.page >= livePdf.numPages;
    badge.textContent = `${livePdf.page} / ${livePdf.numPages}장`;
    badge.classList.remove('hidden');
  } else {
    prev.disabled = true;
    next.disabled = true;
    badge.classList.add('hidden');
  }
  updatePptStrip();
}

// ── PPT 필름띠: 송출 중인 PPT의 전체 장을 작게 늘어놓고 지금 장을 표시 ──
const stripEl = document.getElementById('pptStrip');
const stripThumbCache = new Map();  // `${visualId}:${page}` → dataURL
let stripFor = null;                // 지금 띠가 그려진 visualId
async function renderStripThumb(v, pageNum) {
  const key = `${v.id}:${pageNum}`;
  if (stripThumbCache.has(key)) return stripThumbCache.get(key);
  const { doc } = await ensurePdfDoc(v);
  const page = await doc.getPage(pageNum);
  const vp1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: 208 / vp1.width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width);
  c.height = Math.round(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const url = c.toDataURL('image/jpeg', 0.7);
  stripThumbCache.set(key, url);
  return url;
}
async function updatePptStrip() {
  // 송출 중인 PPT가 우선, 아니면 목록에서 고른 PPT를 미리 보기로
  const selV = getVisual(selectedVisualId);
  let v = null;
  let numPages = 0;
  if (selV && (selV.kind === 'pdf' || selV.kind === 'ppt') && (!livePdf || selV.id !== livePdf.visualId)) {
    v = selV;
    try {
      const { doc } = await ensurePdfDoc(v);
      numPages = doc.numPages;
    } catch (_) { v = null; }
    // 기다리는 사이 선택이 바뀌었으면 그만둔다
    if (selectedVisualId !== (selV && selV.id)) return;
  } else if (livePdf) {
    v = getVisual(livePdf.visualId);
    numPages = livePdf.numPages;
  }
  if (!v || !numPages) {
    stripEl.classList.add('hidden');
    stripEl.innerHTML = '';
    stripFor = null;
    return;
  }
  const isLiveStrip = !!(livePdf && livePdf.visualId === v.id);
  stripEl.classList.remove('hidden');
  if (stripFor !== v.id || stripEl.children.length !== numPages) {
    // 띠 새로 만들기 (장 수만큼 칸을 깔고 그림은 뒤에서 채움)
    stripFor = v.id;
    stripEl.innerHTML = '';
    for (let p = 1; p <= numPages; p++) {
      const t = document.createElement('div');
      t.className = 'pthumb';
      t.dataset.page = p;
      const img = document.createElement('img');
      img.alt = '';
      t.appendChild(img);
      const n = document.createElement('span');
      n.className = 'pnum';
      n.textContent = p;
      t.appendChild(n);
      t.addEventListener('click', () => {
        if (livePdf && livePdf.visualId === v.id) {
          changePage(p - livePdf.page);
        } else {
          v.lastPage = p;   // 송출 시작 장으로 기억
          saveState();
          updatePptStrip();
        }
      });
      stripEl.appendChild(t);
      const pageNo = p;
      renderStripThumb(v, pageNo).then((url) => {
        const el = stripEl.querySelector(`.pthumb[data-page="${pageNo}"] img`);
        if (el && stripFor === v.id) el.src = url;
      }).catch(() => {});
    }
  }
  const markPage = isLiveStrip ? livePdf.page : Math.min(Math.max(v.lastPage || 1, 1), numPages);
  for (const t of stripEl.children) {
    const p = Number(t.dataset.page);
    t.classList.toggle('cur', isLiveStrip && p === markPage);
    t.classList.toggle('sel', !isLiveStrip && p === markPage);
    t.title = isLiveStrip ? `${p}장으로 넘어가기` : `누르면 ${p}장부터 시작`;
  }
  const cur = stripEl.querySelector('.pthumb.cur, .pthumb.sel');
  if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
}

// ══════════════════════════════════════════════════════
// 패널 포커스 + 키보드
// ══════════════════════════════════════════════════════
let focusedPanel = 'sound'; // 'visual' | 'sound'
const visualPanelEl = document.getElementById('visualPanel');
const soundPanelEl = document.getElementById('soundPanel');

function focusPanel(which) {
  focusedPanel = which;
  visualPanelEl.classList.toggle('focused', which === 'visual');
  soundPanelEl.classList.toggle('focused', which === 'sound');
}

visualPanelEl.addEventListener('mousedown', () => focusPanel('visual'));
soundPanelEl.addEventListener('mousedown', () => focusPanel('sound'));

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (e.key === 'Escape') document.activeElement.blur();
    return;
  }

  switch (e.key) {
    case 'Tab':
      e.preventDefault();
      focusPanel(focusedPanel === 'visual' ? 'sound' : 'visual');
      break;
    case 'Enter':
      e.preventDefault();
      if (focusedPanel === 'visual') goVisual(getVisual(selectedVisualId));
      else toggleSelectedSound();
      break;
    case ' ':
      e.preventDefault();
      if (focusedPanel === 'sound') toggleSelectedSound();
      else goVisual(getVisual(selectedVisualId)); // 스페이스 = 영상 전환
      break;
    case 'ArrowUp':
      e.preventDefault();
      if (focusedPanel === 'visual') moveVisualSelection(-1);
      else moveSoundSelection(-1);
      break;
    case 'ArrowDown':
      e.preventDefault();
      if (focusedPanel === 'visual') moveVisualSelection(1);
      else moveSoundSelection(1);
      break;
    case 'ArrowLeft':
      if (livePdf) { e.preventDefault(); changePage(-1); }
      else if (focusedPanel === 'visual' && visualView === 'grid') { e.preventDefault(); moveVisualSelection(-1); }
      break;
    case 'ArrowRight':
      if (livePdf) { e.preventDefault(); changePage(1); }
      else if (focusedPanel === 'visual' && visualView === 'grid') { e.preventDefault(); moveVisualSelection(1); }
      break;
    case 'PageUp': // 프리젠터 리모컨 (이전)
      e.preventDefault();
      changePage(-1);
      break;
    case 'PageDown': // 프리젠터 리모컨 (다음)
      e.preventDefault();
      changePage(1);
      break;
    case 'Escape':
      stopAllSounds(1.0);
      break;
    case 'b':
    case 'B':
      if (!e.metaKey && !e.ctrlKey) setBlackout(!blackout);
      break;
    case 'r':
    case 'R':
      if (!e.metaKey && !e.ctrlKey && focusedPanel === 'sound') restartSelectedSound();
      break;
    case 'Backspace':
    case 'Delete':
      if (focusedPanel === 'visual') deleteSelectedVisual();
      else deleteSelectedSound();
      break;
  }
});

// 출력 창에서 눌린 키(프리젠터가 출력 창에 포커스된 경우) → 동일 처리
window.api.onRemoteKey((key) => {
  switch (key) {
    case 'PageUp': case 'ArrowLeft': changePage(-1); break;
    case 'PageDown': case 'ArrowRight': case ' ': changePage(1); break;
    case 'b': case 'B': setBlackout(!blackout); break;
  }
});

// ── 드래그 앤 드롭 ────────────────────────────────────
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    document.body.classList.add('drop-active');
  }
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) document.body.classList.remove('drop-active');
});
window.addEventListener('drop', (e) => {
  document.body.classList.remove('drop-active');
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  const audioPaths = [], visualPaths = [];
  const audioExt = /\.(mp3|wav|m4a|aac|ogg|flac|aiff?|aif)$/i;
  for (const f of e.dataTransfer.files) {
    const p = window.api.pathForFile(f);
    if (!p) continue;
    if (audioExt.test(p)) audioPaths.push(p);
    else visualPaths.push(p);
  }
  if (audioPaths.length) addSoundFiles(audioPaths);
  if (visualPaths.length) addVisualFiles(visualPaths);
});

// ══════════════════════════════════════════════════════
// 출력 창 관리
// ══════════════════════════════════════════════════════
const displaySel = document.getElementById('displaySel');
const btnOutput = document.getElementById('btnOutput');
let outputOpen = false;

async function refreshDisplays() {
  const displays = await window.api.listDisplays();
  const prev = displaySel.value;
  displaySel.innerHTML = '';
  for (const d of displays) {
    const o = document.createElement('option');
    o.value = d.id;
    o.textContent = `${d.label} (${d.width}×${d.height})${d.primary ? ' — 주 화면' : ''}`;
    displaySel.appendChild(o);
  }
  // 이전 선택 유지, 없으면 주 화면이 아닌 화면을 기본 선택
  const opts = [...displaySel.options];
  if (prev && opts.some(o => o.value === prev)) displaySel.value = prev;
  else {
    const ext = displays.find(d => !d.primary);
    if (ext) displaySel.value = String(ext.id);
  }
}

btnOutput.addEventListener('click', async () => {
  if (outputOpen) {
    await window.api.closeOutput();
  } else {
    await refreshDisplays();
    await window.api.openOutput(Number(displaySel.value));
  }
});

function updateOutputButton() {
  btnOutput.classList.toggle('live', outputOpen);
  btnOutput.textContent = outputOpen ? '⏹ 출력 끄기' : '🖥 출력 시작';
}

window.api.onOutputOpened(() => { outputOpen = true; updateOutputButton(); });
window.api.onOutputClosed(() => { outputOpen = false; updateOutputButton(); });

// 출력 창이 준비되면 현재 송출 상태를 다시 보낸다
window.api.onOutputReady(async () => {
  outputOpen = true;
  updateOutputButton();
  const v = getVisual(liveVisualId);
  if (v && v.kind === 'video' && activeKind === 'video') {
    sendOutput({ kind: 'video', url: window.api.fileURL(v.path), loop: v.loop, fade: 0.3 });
  } else if (livePdf) {
    const vv = getVisual(livePdf.visualId);
    if (vv) {
      try {
        const dataURL = await renderPdfPage(vv, livePdf.page);
        sendOutput({ kind: 'image', dataURL, fade: 0.3 });
      } catch {}
    }
  }
  if (blackout) sendOutput({ kind: 'blackout', on: true, fade: 0 });
});

// ══════════════════════════════════════════════════════
// 출력 장치 / 마스터 볼륨 (SoundCast 이식)
// ══════════════════════════════════════════════════════
const outputSel = document.getElementById('outputDevice');
let currentSinkId = 'default';
let savedSinkLabel = '';

async function refreshOutputDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outs = devs.filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default');
    outputSel.innerHTML = '';
    const def = document.createElement('option');
    def.value = 'default';
    def.textContent = '시스템 기본 출력';
    outputSel.appendChild(def);
    outs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `출력 장치 ${i + 1}`;
      outputSel.appendChild(o);
    });
    const opts = [...outputSel.options];
    if (opts.some(o => o.value === currentSinkId)) {
      outputSel.value = currentSinkId;
    } else {
      const byLabel = savedSinkLabel && opts.find(o => o.textContent === savedSinkLabel);
      if (byLabel) {
        outputSel.value = byLabel.value;
        await applySink(byLabel.value, false);
      } else {
        outputSel.value = 'default';
        if (currentSinkId !== 'default') await applySink('default', false);
      }
    }
  } catch (e) {
    console.error('출력 장치 목록을 불러올 수 없습니다:', e);
  }
}

async function applySink(id, persist = true) {
  try {
    await audioCtx.setSinkId(id === 'default' ? '' : id);
    currentSinkId = id;
    savedSinkLabel = id === 'default' ? '' : (outputSel.selectedOptions[0]?.textContent || '');
    if (persist) saveState();
  } catch (e) {
    console.error('출력 장치 전환 실패:', e);
    outputSel.value = currentSinkId;
  }
}

outputSel.addEventListener('change', () => applySink(outputSel.value));
navigator.mediaDevices.addEventListener('devicechange', refreshOutputDevices);

const masterVolEl = document.getElementById('masterVol');
const masterVolVal = document.getElementById('masterVolVal');
masterVolEl.addEventListener('input', () => {
  masterVolume = masterVolEl.value / 100;
  masterGain.gain.setTargetAtTime(masterVolume, audioCtx.currentTime, 0.03);
  masterVolVal.textContent = `${masterVolEl.value}%`;
});
masterVolEl.addEventListener('change', () => saveState());

// ══════════════════════════════════════════════════════
// 버튼 연결
// ══════════════════════════════════════════════════════
document.getElementById('btnAddVisual').addEventListener('click', async () => {
  const paths = await window.api.openVideos();
  if (paths.length) addVisualFiles(paths);
});
document.getElementById('btnDelVisual').addEventListener('click', deleteSelectedVisual);
document.getElementById('btnAddFolder').addEventListener('click', async () => {
  const name = await askText('새 폴더 이름');
  if (!name) return;
  if (folderByName(name)) { alert('같은 이름의 폴더가 이미 있습니다.'); return; }
  folders.push({ id: nextFolderId++, name });
  renderVisualList();
  saveState();
});
document.getElementById('btnGoVisual').addEventListener('click', () => goVisual(getVisual(selectedVisualId)));
document.getElementById('btnBlack').addEventListener('click', () => setBlackout(!blackout));

// 목록 ↔ 아이콘 보기 전환
const btnVView = document.getElementById('btnVView');
function updateVViewBtn() {
  btnVView.textContent = visualView === 'grid' ? '☰ 목록' : '⊞ 아이콘';
}
btnVView.addEventListener('click', () => {
  visualView = visualView === 'grid' ? 'list' : 'grid';
  updateVViewBtn();
  renderVisualList();
  const el = vlistEl.querySelector(`[data-vid="${selectedVisualId}"]`);
  if (el) el.scrollIntoView({ block: 'nearest' });
  saveState();
});
document.getElementById('btnPrevPage').addEventListener('click', () => changePage(-1));
document.getElementById('btnNextPage').addEventListener('click', () => changePage(1));

document.getElementById('btnAddSound').addEventListener('click', async () => {
  const paths = await window.api.openAudios();
  if (paths.length) addSoundFiles(paths);
});
document.getElementById('btnGoSound').addEventListener('click', toggleSelectedSound);
document.getElementById('btnStopAll').addEventListener('click', () => stopAllSounds(1.0));

// ══════════════════════════════════════════════════════
// 저장 / 복원
// ══════════════════════════════════════════════════════
let saveTimer = 0;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    window.api.saveState({
      masterVolume,
      visualView,
      outputDeviceId: currentSinkId,
      outputDeviceLabel: savedSinkLabel,
      folders: folders.map(f => ({ id: f.id, name: f.name })),
      visuals: visuals.map(v => ({ path: v.path, name: v.name, kind: v.kind, loop: v.loop, pdfPath: v.pdfPath, lastPage: v.lastPage, folderId: v.folderId })),
      userSounds: sounds.filter(s => s.kind === 'file').map(s => ({ path: s.path, name: s.name, loop: s.loop })),
      bundledLoops: Object.fromEntries(
        sounds.filter(s => s.kind === 'bundled').map(s => [window.api.basename(s.path), s.loop])
      ),
    });
  }, 400);
}

async function load() {
  // 1. 내장 음원 22곡
  const lib = await window.api.libraryManifest();
  const state = await window.api.loadState();
  const bundledLoops = state?.bundledLoops || {};

  // 폴더 복원 (없으면 기본 3개: 로고 / 배경 / PPT)
  if (Array.isArray(state?.folders) && state.folders.length) {
    folders = state.folders.map((f) => ({ id: f.id, name: f.name }));
    nextFolderId = Math.max(...folders.map((f) => f.id)) + 1;
  }
  ensureDefaultFolders();

  if (lib && lib.manifest?.bundled) {
    for (const item of lib.manifest.bundled) {
      sounds.push({
        id: nextSoundId++, kind: 'bundled',
        path: window.api.joinPath(lib.dir, item.file),
        name: item.name, category: item.category, memo: item.memo || '',
        loop: bundledLoops[item.file] ?? (item.defaults?.loop ?? false),
        fadeIn: item.defaults?.fadeIn ?? DEFAULT_FADE_IN,
        fadeOut: item.defaults?.fadeOut ?? DEFAULT_FADE_OUT,
        duration: null, missing: false, rt: { status: 'idle', position: 0 },
      });
    }
  }

  // 2. 저장된 상태
  if (state) {
    visualView = state.visualView === 'grid' ? 'grid' : 'list';
    updateVViewBtn();
    masterVolume = state.masterVolume ?? 1.0;
    masterVolEl.value = Math.round(masterVolume * 100);
    masterVolVal.textContent = `${masterVolEl.value}%`;
    masterGain.gain.value = masterVolume;
    currentSinkId = state.outputDeviceId ?? 'default';
    savedSinkLabel = state.outputDeviceLabel ?? '';

    for (const s of state.userSounds || []) {
      const missing = !(await window.api.fileExists(s.path));
      sounds.push({
        id: nextSoundId++, kind: 'file', path: s.path,
        name: s.name || window.api.basename(s.path), category: '내 파일', memo: '',
        loop: s.loop ?? false, fadeIn: DEFAULT_FADE_IN, fadeOut: DEFAULT_FADE_OUT,
        duration: null, missing, rt: { status: 'idle', position: 0 },
      });
    }

    for (const v of state.visuals || []) {
      const missing = !(await window.api.fileExists(v.path));
      const nv = {
        id: nextVisualId++, path: v.path, name: (v.name || window.api.basename(v.path)).normalize('NFC'),
        kind: v.kind, loop: v.loop ?? (v.kind === 'video'), missing, lastPage: v.lastPage,
        folderId: v.folderId,
        pdfPath: v.pdfPath && (await window.api.fileExists(v.pdfPath)) ? v.pdfPath : null,
      };
      assignFolder(nv);
      visuals.push(nv);
    }
  }

  if (sounds.length) selectedSoundId = sounds[0].id;
  if (visuals.length) selectedVisualId = visuals[0].id;

  renderSoundList();
  renderVisualList();
  updateSoundGoButton();
  updatePptNav();
  updateVideoSoundButton();
  focusPanel('visual');

  await refreshDisplays();
  await refreshOutputDevices();
  if (currentSinkId !== 'default' && outputSel.value === currentSinkId) {
    await applySink(currentSinkId, false);
  }
  outputOpen = await window.api.outputIsOpen();
  updateOutputButton();

  loadDurations();
}

load();

// ── 자가 시험용 훅 (UI에 나타나지 않음) ───────────────
// 자동 업데이트: 공연 중 여부(메인 프로세스가 물어봄) + 상태 표시
window.__mcBusy = () => !!inst || allInstances.size > 0 || videoSoundOn || liveVisualId != null || blackout;
const updStatusEl = document.getElementById('updStatus');
window.api.onUpdateStatus((s) => {
  let text = '';
  if (s.state === 'downloading') text = `⬇ 새 버전 ${s.latest} 받는 중 ${Math.round((s.progress || 0) * 100)}%`;
  else if (s.state === 'ready') text = `✅ 새 버전 ${s.latest} 준비됨 — 앱을 끄면 반영돼요`;
  else if (s.state === 'installing') text = '🔄 새 버전으로 바꾸는 중…';
  else if (s.state === 'error') text = '';
  updStatusEl.textContent = text;
  updStatusEl.classList.toggle('hidden', !text);
});

window.__mc = {
  addVisualFiles,
  addSoundFiles,
  goVisualById: (id) => goVisual(getVisual(id)),
  setVideoSound,
  state: () => ({
    insts: allInstances.size,
    playToken,
    visualToken,
    inst: inst ? { id: inst.snd.id, name: inst.snd.name, state: inst.state, t: inst.audio.currentTime, paused: inst.audio.paused } : null,
    liveVisualId,
    visualView,
    folders: folders.map(f => ({ ...f })),
    livePdf: livePdf ? { ...livePdf } : null,
    activeKind,
    blackout,
    videoSoundOn,
    autoPausedSoundId,
    videoGainValue: videoGain.gain.value,
    audioCtxState: audioCtx.state,
    selectedSoundId,
    selectedVisualId,
    focusedPanel,
    soundCount: sounds.length,
    visualCount: visuals.length,
    visuals: visuals.map(v => ({ id: v.id, name: v.name, kind: v.kind, loop: v.loop, missing: v.missing, folderId: v.folderId })),
  }),
};

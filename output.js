/* MoodCast 출력 창 — 메인 창의 명령을 받아 전체 화면으로 송출한다.
 * 소리는 절대 내지 않는다(영상 소리는 메인 창이 음향 장치로 재생). */

const videos = [document.getElementById('vA'), document.getElementById('vB')];
const images = [document.getElementById('iA'), document.getElementById('iB')];
const blackLayer = document.getElementById('blackLayer');
let videoIdx = 0;
let imageIdx = 0;
let activeKind = null;

function setFade(el, sec) {
  el.style.transition = `opacity ${sec}s ease`;
}

function showVideo(url, loop, fade) {
  const next = videos[1 - videoIdx];
  const cur = videos[videoIdx];
  setFade(next, fade); setFade(cur, fade);
  next.muted = true; // 출력 창은 항상 무음
  next.src = url;
  next.loop = loop;
  next.currentTime = 0;
  next.play().catch(() => {});
  next.classList.add('show');
  cur.classList.remove('show');
  for (const im of images) { setFade(im, fade); im.classList.remove('show'); }
  setTimeout(() => {
    if (!cur.classList.contains('show')) { try { cur.pause(); cur.removeAttribute('src'); cur.load(); } catch {} }
  }, fade * 1000 + 100);
  videoIdx = 1 - videoIdx;
  activeKind = 'video';
}

function showImage(dataURL, fade) {
  const next = images[1 - imageIdx];
  const cur = images[imageIdx];
  setFade(next, fade); setFade(cur, fade);
  next.src = dataURL;
  next.classList.add('show');
  cur.classList.remove('show');
  if (activeKind === 'video') {
    for (const v of videos) {
      setFade(v, fade);
      v.classList.remove('show');
      setTimeout(() => {
        if (!v.classList.contains('show')) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch {} }
      }, fade * 1000 + 100);
    }
  }
  imageIdx = 1 - imageIdx;
  activeKind = 'image';
}

function clearAll(fade) {
  for (const v of videos) {
    setFade(v, fade);
    v.classList.remove('show');
    setTimeout(() => {
      if (!v.classList.contains('show')) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch {} }
    }, fade * 1000 + 100);
  }
  for (const im of images) { setFade(im, fade); im.classList.remove('show'); }
  activeKind = null;
}

window.api.onVisualCmd((cmd) => {
  try {
    switch (cmd.kind) {
      case 'video': showVideo(cmd.url, cmd.loop, cmd.fade ?? 1.0); break;
      case 'image': showImage(cmd.dataURL, cmd.fade ?? 0.3); break;
      case 'clear': clearAll(cmd.fade ?? 1.0); break;
      case 'blackout':
        blackLayer.style.transitionDuration = `${cmd.fade ?? 0.6}s`;
        blackLayer.classList.toggle('show', !!cmd.on);
        break;
      case 'setloop':
        for (const v of videos) if (v.classList.contains('show')) v.loop = !!cmd.loop;
        break;
    }
  } catch (e) {
    console.error('출력 명령 처리 실패:', e);
  }
});

// 프리젠터 리모컨이 출력 창에 포커스돼 있어도 동작하도록 키를 메인으로 전달
window.addEventListener('keydown', (e) => {
  const forward = ['PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', ' ', 'b', 'B'];
  if (forward.includes(e.key)) {
    e.preventDefault();
    window.api.sendOutputKey(e.key);
  }
});

// 준비 완료 → 메인이 현재 화면을 다시 보내준다
window.api.notifyOutputReady();

// Butcher Blocks v0.1 — main entry, desktop orbit/keyboard controls, and WebXR loop
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SoundFX } from './audio.js';
import { TetrisBoard } from './board.js';
import { ButcherScene } from './scene.js';
import { XRManager } from './xr.js';

const $ = id => document.getElementById(id);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;
renderer.xr.enabled = true;
renderer.setClearColor(0x0f172a, 1);
document.body.prepend(renderer.domElement);

const camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.02, 40);
camera.position.set(0.62, 0.72, 0.78);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.target.set(0, 0.34, 0);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 0.42;
orbit.maxDistance = 2.4;
orbit.maxPolarAngle = Math.PI * 0.49;
orbit.update();

const sfx = new SoundFX();
const bs = new ButcherScene(renderer);

let board;
board = new TetrisBoard({
  onMove: () => sfx.move(),
  onRotate: () => sfx.rotate(),
  onLock: () => sfx.lock(),
  onHardDrop: () => sfx.hardDrop(),
  onUndo: () => {
    sfx.undo();
    showToast('Undid last placement');
  },
  onClear: ({ layers, count }) => {
    sfx.clear(count);
    bs.spawnClearBurst(layers);
    showToast(count > 1 ? `${count}× LAYER CLEAR!` : 'LAYER CLEARED!');
  },
  onGameOver: () => {
    sfx.gameOver();
    showToast('Stack full — press Space or Trigger to retry');
  },
  onChange: b => {
    const target = b || board;
    if (!target) return;
    bs.syncBoard(target);
    updateDesktopHud(target);
  },
});

// Start paused on title overlay; restore last mode (defaults to Place Mode for effortless bare-hand play)
board.paused = true;
try {
  const savedMode = localStorage.getItem('bb-mode');
  board.setMode(savedMode === 'drop' ? 'drop' : 'place');
} catch (_) {
  board.setMode('place');
}
bs.syncBoard(board);
updateDesktopHud(board);

const xr = new XRManager(renderer, camera, bs, board, sfx, status => {
  if (status === 'placing') {
    showToast('Aim at your kitchen island or coffee table & pull Trigger');
  } else if (status === 'playing-ar') {
    $('overlay').hidden = true;
    $('hud').hidden = true;
  } else if (status === 'playing-vr') {
    $('overlay').hidden = true;
    $('hud').hidden = true;
  } else if (status === 'desktop') {
    $('overlay').hidden = false;
    $('hud').hidden = true;
    board.paused = true;
  }
});

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2200);
}

function updateDesktopHud(b = board) {
  if (!b) return;
  $('hScore').textContent = b.score;
  $('hLayers').textContent = b.layersCleared;
  $('hLevel').textContent = b.level;
  const mb = $('btnMode');
  if (mb) mb.textContent = b.mode === 'place' ? 'Mode: Place (No Gravity)' : 'Mode: Classic Drop';
  const mDrop = $('modeDrop');
  const mPlace = $('modePlace');
  if (mDrop && mPlace) {
    mDrop.classList.toggle('on', b.mode === 'drop');
    mPlace.classList.toggle('on', b.mode === 'place');
  }
}

// Detect WebXR capabilities and label the main CTA clearly
xr.checkSupport().then(({ ar, vr }) => {
  const btn = $('btnXR');
  const note = $('xrNote');
  if (ar) {
    btn.disabled = false;
    btn.textContent = 'Enter Mixed Reality (Quest 3)';
    note.textContent = 'WebXR Passthrough MR ready — aim at your kitchen island or coffee table to anchor the board.';
  } else if (vr) {
    btn.disabled = false;
    btn.textContent = 'Enter Immersive VR';
    note.textContent = 'WebXR VR ready on this headset (passthrough MR is available on Meta Quest 3).';
  } else {
    btn.disabled = true;
    btn.textContent = 'Mixed Reality (Open on Quest 3)';
    note.textContent = 'Open this HTTPS link in Meta Quest 3 Browser for passthrough MR, or play right here on desktop.';
  }
});

$('btnXR').onclick = async () => {
  try {
    await xr.enterXR(true);
  } catch (err) {
    showToast('Could not start XR: ' + (err.message || err));
  }
};

$('btnDesktop').onclick = () => {
  sfx.unlock();
  $('overlay').hidden = true;
  $('hud').hidden = false;
  if (board.gameOver) board.reset();
  board.paused = false;
  bs.syncBoard(board);
  updateDesktopHud();
};

$('modeDrop').onclick = () => {
  board.setMode('drop');
  try { localStorage.setItem('bb-mode', 'drop'); } catch (_) {}
  showToast('Classic Drop Mode');
};

$('modePlace').onclick = () => {
  board.setMode('place');
  try { localStorage.setItem('bb-mode', 'place'); } catch (_) {}
  showToast('Place Mode: pinch to grab from the Next Block pedestal & place in the well');
};

$('btnMode').onclick = () => {
  const next = board.mode === 'place' ? 'drop' : 'place';
  board.setMode(next);
  try { localStorage.setItem('bb-mode', next); } catch (_) {}
  showToast(next === 'place' ? 'Place Mode (No Gravity)' : 'Classic Drop Mode');
};

$('btnUndo').onclick = () => {
  sfx.unlock();
  if (!board.undo()) showToast('Nothing to undo');
};

$('btnRestart').onclick = () => {
  sfx.unlock();
  board.reset();
  board.paused = false;
  showToast('Fresh stack!');
};

$('btnMute').onclick = () => {
  sfx.muted = !sfx.muted;
  $('btnMute').textContent = sfx.muted ? 'Sound: Off' : 'Sound: On';
};

$('btnMenu').onclick = () => {
  board.paused = true;
  $('overlay').hidden = false;
  $('hud').hidden = true;
};

// Desktop camera-relative keyboard controls (stays intuitive as you orbit 360°!)
window.addEventListener('keydown', e => {
  if (xr.session || !$('overlay').hidden) return;
  const k = e.key.toLowerCase();
  if (k === 'u' || k === 'backspace') {
    e.preventDefault();
    if (!board.undo()) showToast('Nothing to undo');
    return;
  }
  if (k === 'g') {
    const next = board.mode === 'place' ? 'drop' : 'place';
    board.setMode(next);
    showToast(next === 'place' ? 'Place Mode (No Gravity)' : 'Classic Drop Mode');
    return;
  }
  if (k === 'm') {
    sfx.muted = !sfx.muted;
    $('btnMute').textContent = sfx.muted ? 'Sound: Off' : 'Sound: On';
    return;
  }
  if (k === 'p') {
    board.paused = !board.paused;
    showToast(board.paused ? 'Paused' : 'Resumed');
    return;
  }
  if (board.gameOver) {
    if (k === ' ' || k === 'enter') {
      e.preventDefault();
      board.reset();
      board.paused = false;
    }
    return;
  }

  const b = xr.cameraBasisOnBoard();
  if (k === 'w' || k === 'arrowup') {
    e.preventDefault();
    board.move(b.fx, 0, b.fz);
  } else if (k === 's' || k === 'arrowdown') {
    e.preventDefault();
    board.move(-b.fx, 0, -b.fz);
  } else if (k === 'd' || k === 'arrowright') {
    e.preventDefault();
    board.move(b.rx, 0, b.rz);
  } else if (k === 'a' || k === 'arrowleft') {
    e.preventDefault();
    board.move(-b.rx, 0, -b.rz);
  } else if (k === 'q') {
    board.rotate('y', 1);
  } else if (k === 'e') {
    board.rotate('y', -1);
  } else if (k === 'r') {
    const axis = b.rx !== 0 ? 'x' : 'z';
    const sign = (b.rx !== 0 ? b.rx : b.rz);
    board.rotate(axis, -sign);
  } else if (k === 'f') {
    const axis = b.rx !== 0 ? 'x' : 'z';
    const sign = (b.rx !== 0 ? b.rx : b.rz);
    board.rotate(axis, sign);
  } else if (k === 'z') {
    const axis = b.fx !== 0 ? 'x' : 'z';
    const sign = (b.fx !== 0 ? b.fx : b.fz);
    board.rotate(axis, sign);
  } else if (k === 'c') {
    const axis = b.fx !== 0 ? 'x' : 'z';
    const sign = (b.fx !== 0 ? b.fx : b.fz);
    board.rotate(axis, -sign);
  } else if (k === ' ') {
    e.preventDefault();
    board.hardDrop();
  } else if (k === 'shift') {
    board.softDrop = true;
  }
});

window.addEventListener('keyup', e => {
  if (e.key.toLowerCase() === 'shift') board.softDrop = false;
});

window.addEventListener('resize', () => {
  if (xr.session) return;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let lastT = performance.now();
renderer.setAnimationLoop((now, frame) => {
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;

  xr.tick(dt, frame);
  board.tick(dt);
  bs.tick(dt);
  if (!xr.session) {
    orbit.update();
    bs.updateWingFacing(camera.position, dt, false);
  }

  renderer.render(bs.scene, camera);
});

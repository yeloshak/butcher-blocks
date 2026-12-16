// Quest 3 WebXR Mixed Reality controller:
// - Surface hit-test placement onto kitchen island / coffee table (with instant fallback)
// - 360-degree walk-around camera-relative controls
// - Direct Right-Grip wrist-twist 90-degree snap rotation + hand slide + haptics
// - Classic dual-thumbstick + trigger controls in parallel
import * as THREE from 'three';
import { CELL, BASE_H } from './scene.js';
import { GRID_X, GRID_Y, GRID_Z } from './board.js';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qDelta = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _invBoardQ = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();
const _snapM4 = new THREE.Matrix4();

// Snap any 3D rotation quaternion to the nearest of the 24 exact orthogonal 90-degree cube rotations
function snapOrthoBasis(quat) {
  _m4.makeRotationFromQuaternion(quat);
  const e = _m4.elements; // column-major: col0=[0,1,2], col1=[4,5,6], col2=[8,9,10]
  const pickAxis = (cx, cy, cz, exclude = -1) => {
    const vals = [cx, cy, cz];
    let bestI = 0, bestAbs = -1;
    for (let i = 0; i < 3; i++) {
      if (i === exclude) continue;
      if (Math.abs(vals[i]) > bestAbs) { bestAbs = Math.abs(vals[i]); bestI = i; }
    }
    const out = [0, 0, 0];
    out[bestI] = vals[bestI] >= 0 ? 1 : -1;
    return { vec: out, idx: bestI };
  };
  const c0 = pickAxis(e[0], e[1], e[2]);
  const c1 = pickAxis(e[4], e[5], e[6], c0.idx);
  // Cross product c0 x c1 guarantees right-handed det = +1 (never mirrors)
  const a = c0.vec, b = c1.vec;
  const c2 = [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  return [a, b, c2];
}

function applyBasisToCells(cells, basis) {
  const [c0, c1, c2] = basis;
  return cells.map(([x, y, z]) => [
    c0[0] * x + c1[0] * y + c2[0] * z,
    c0[1] * x + c1[1] * y + c2[1] * z,
    c0[2] * x + c1[2] * y + c2[2] * z,
  ]);
}

function basisToQuat(basis, outQuat) {
  const [c0, c1, c2] = basis;
  _snapM4.set(
    c0[0], c1[0], c2[0], 0,
    c0[1], c1[1], c2[1], 0,
    c0[2], c1[2], c2[2], 0,
    0, 0, 0, 1
  );
  return outQuat.setFromRotationMatrix(_snapM4);
}

export class XRManager {
  constructor(renderer, camera, butcherScene, board, sfx, onStatus) {
    this.renderer = renderer;
    this.camera = camera;
    this.bs = butcherScene;
    this.board = board;
    this.sfx = sfx;
    this.onStatus = onStatus || (() => {});

    this.session = null;
    this.isAR = false;
    this.placing = false;
    this.hitTestSource = null;
    this.hitTestRequested = false;
    this.hasHitPose = false;

    // Input repeat / edge-detection state
    this.moveCD = 0;
    this.rotCD = 0;
    this.prevBtns = { left: [], right: [] };

    // Direct grab & wrist-twist state (Drop Mode Grip) + Place Mode Hand-Carry state
    this.grab = {
      active: false,
      ctrl: null,
      refPos: new THREE.Vector3(),
      refQuat: new THREE.Quaternion(),
      dropArmed: true,
    };

    this.placeGrab = {
      active: false,
      ctrl: null,
      refQuatLocal: new THREE.Quaternion(),
      origCells: null,
      lastKey: '',
      preview: null,
    };

    // Setup two WebXR controller rays / visuals
    this.ctrl0 = renderer.xr.getController(0);
    this.ctrl1 = renderer.xr.getController(1);
    this._setupController(this.ctrl0);
    this._setupController(this.ctrl1);
    this.bs.scene.add(this.ctrl0, this.ctrl1);
  }

  _setupController(ctrl) {
    // Subtle glowing pointer dot at controller tip
    const tip = new THREE.Mesh(
      new THREE.SphereGeometry(0.012, 12, 12),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24 })
    );
    ctrl.add(tip);

    // Trigger / Hand-Pinch press (selectstart)
    ctrl.addEventListener('selectstart', () => {
      if (!this.session) return;
      if (this.placing) {
        this._confirmPlacement();
        return;
      }
      if (this.board.gameOver) {
        this.board.reset();
        this.sfx.placeBoard();
        this._pulse(ctrl, 0.5, 40);
        return;
      }
      if (this.board.mode === 'place') {
        this._beginPlaceGrab(ctrl);
        return;
      }
      // Drop Mode: right trigger = hard drop, left trigger = soft drop
      const hand = ctrl.userData.handedness;
      if (hand === 'left') {
        this.board.softDrop = true;
      } else {
        this.board.hardDrop();
        this._pulse(ctrl, 0.75, 55);
      }
    });

    ctrl.addEventListener('selectend', () => {
      if (this.board.mode === 'place') {
        if (this.placeGrab.active && this.placeGrab.ctrl === ctrl) {
          this._endPlaceGrab(ctrl);
        }
        return;
      }
      if (ctrl.userData.handedness === 'left') {
        this.board.softDrop = false;
      }
    });

    // Grip press (squeezestart): in Place Mode also grabs from pedestal; in Drop Mode wrist-twist rotates
    ctrl.addEventListener('squeezestart', () => {
      if (!this.session || this.placing || this.board.gameOver) return;
      if (this.board.mode === 'place') {
        this._beginPlaceGrab(ctrl);
        return;
      }
      this.grab.active = true;
      this.grab.ctrl = ctrl;
      ctrl.getWorldPosition(this.grab.refPos);
      ctrl.getWorldQuaternion(this.grab.refQuat);
      this.grab.dropArmed = true;
      this._pulse(ctrl, 0.25, 20);
    });

    ctrl.addEventListener('squeezeend', () => {
      if (this.placeGrab.active && this.placeGrab.ctrl === ctrl) {
        this._endPlaceGrab(ctrl);
      }
      if (this.grab.ctrl === ctrl) {
        this.grab.active = false;
        this.grab.ctrl = null;
      }
    });

    ctrl.addEventListener('connected', e => {
      ctrl.userData.handedness = e.data.handedness || 'right';
      ctrl.userData.gamepad = e.data.gamepad || null;
    });
    ctrl.addEventListener('disconnected', () => {
      ctrl.userData.gamepad = null;
      if (this.grab.ctrl === ctrl) {
        this.grab.active = false;
        this.grab.ctrl = null;
      }
    });
  }

  _pulse(ctrl, strength = 0.4, ms = 25) {
    const gp = ctrl && ctrl.userData && ctrl.userData.gamepad;
    const h = gp && gp.hapticActuators && gp.hapticActuators[0];
    if (h && typeof h.pulse === 'function') {
      h.pulse(strength, ms).catch(() => {});
    }
  }

  _pulseRight(strength = 0.4, ms = 25) {
    const r = this.ctrl0.userData.handedness === 'right' ? this.ctrl0 : this.ctrl1;
    this._pulse(r, strength, ms);
  }

  async checkSupport() {
    if (!navigator.xr) return { ar: false, vr: false };
    const ar = await navigator.xr.isSessionSupported('immersive-ar').catch(() => false);
    const vr = await navigator.xr.isSessionSupported('immersive-vr').catch(() => false);
    return { ar, vr };
  }

  async enterXR(preferAR = true) {
    if (!navigator.xr) throw new Error('WebXR not available in this browser');
    this.sfx.unlock();

    const sup = await this.checkSupport();
    const mode = (preferAR && sup.ar) ? 'immersive-ar' : (sup.vr ? 'immersive-vr' : null);
    if (!mode) throw new Error('No WebXR headset session supported on this device');

    const opts = {
      optionalFeatures: ['hit-test', 'local-floor', 'hand-tracking'],
    };
    const session = await navigator.xr.requestSession(mode, opts);
    this.session = session;
    this.isAR = mode === 'immersive-ar';
    this.hitTestSource = null;
    this.hitTestRequested = false;
    this.hasHitPose = false;

    this.renderer.xr.setReferenceSpaceType('local-floor');
    await this.renderer.xr.setSession(session);

    // Transparent background for passthrough MR; dark studio for VR
    this.renderer.setClearColor(0x000000, this.isAR ? 0 : 1);
    this.bs.setXRMode(this.isAR);

    session.addEventListener('end', () => {
      this.session = null;
      this.placing = false;
      this.hitTestSource = null;
      this.hitTestRequested = false;
      this.bs.reticle.visible = false;
      this.bs.boardRoot.visible = true;
      this.bs.boardRoot.position.set(0, 0, 0);
      this.bs.boardRoot.rotation.set(0, 0, 0);
      this.bs.setXRMode(false);
      this.renderer.setClearColor(0x0f172a, 1);
      this.board.paused = false;
      this.onStatus('desktop');
    });

    if (this.isAR) {
      this.startPlacement();
    } else {
      // Vision Pro / VR mode: place directly in front at comfortable tabletop height
      this.bs.boardRoot.position.set(0, 0.85, -0.78);
      this.bs.boardRoot.rotation.set(0, 0, 0);
      this.bs.boardRoot.visible = true;
      this.placing = false;
      this.board.paused = false;
      this.onStatus('playing-vr');
    }
  }

  startPlacement() {
    this.placing = true;
    this.board.paused = true;
    this.bs.boardRoot.visible = false;
    this.bs.reticle.visible = true;
    this.onStatus('placing');
  }

  _confirmPlacement() {
    if (this.hasHitPose) {
      this.bs.boardRoot.position.copy(this.bs.reticle.position);
    } else {
      // Instant fallback: 78 cm in front of headset at counter height
      const xrCam = this.renderer.xr.getCamera();
      xrCam.getWorldPosition(_v1);
      xrCam.getWorldDirection(_v2);
      _v2.y = 0;
      if (_v2.lengthSq() < 1e-4) _v2.set(0, 0, -1);
      _v2.normalize();
      this.bs.boardRoot.position.set(
        _v1.x + _v2.x * 0.78,
        Math.max(0.55, _v1.y - 0.52),
        _v1.z + _v2.z * 0.78
      );
    }

    // Face the front of the butcher block toward the player horizontally
    const xrCam = this.renderer.xr.getCamera();
    xrCam.getWorldPosition(_v1);
    const dx = _v1.x - this.bs.boardRoot.position.x;
    const dz = _v1.z - this.bs.boardRoot.position.z;
    this.bs.boardRoot.rotation.set(0, Math.atan2(dx, dz), 0);

    this.bs.reticle.visible = false;
    this.bs.boardRoot.visible = true;
    this.placing = false;
    this.board.paused = false;
    this.sfx.placeBoard();
    this._pulseRight(0.6, 50);
    this.onStatus('playing-ar');
  }

  // Computes the cardinal board-local (fx, fz) and (rx, rz) vectors aligned with where the player is standing!
  cameraBasisOnBoard() {
    const cam = this.session ? this.renderer.xr.getCamera() : this.camera;
    cam.getWorldDirection(_v1);
    // Transform camera forward into boardRoot's local space
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _v1.applyQuaternion(_invBoardQ);
    _v1.y = 0;
    if (_v1.lengthSq() < 1e-5) _v1.set(0, 0, -1);
    _v1.normalize();

    // Snap forward to nearest cardinal axis on the 5x5 grid
    let fx = 0, fz = 0;
    if (Math.abs(_v1.x) >= Math.abs(_v1.z)) {
      fx = _v1.x >= 0 ? 1 : -1;
    } else {
      fz = _v1.z >= 0 ? 1 : -1;
    }
    // Right vector = forward x up = (-fz, 0, fx)
    const rx = -fz;
    const rz = fx;
    return { fx, fz, rx, rz };
  }

  tick(dt, frame) {
    if (!this.session) return;

    // 1. Hit-test reticle update while placing onto kitchen island / coffee table
    if (this.placing && frame) {
      this._updateHitTest(frame);
      // Fallback floating reticle in front of viewer if no surface locked yet
      if (!this.hasHitPose) {
        const xrCam = this.renderer.xr.getCamera();
        xrCam.getWorldPosition(_v1);
        xrCam.getWorldDirection(_v2);
        _v2.y = 0;
        if (_v2.lengthSq() < 1e-4) _v2.set(0, 0, -1);
        _v2.normalize();
        this.bs.reticle.position.set(
          _v1.x + _v2.x * 0.78,
          Math.max(0.55, _v1.y - 0.52),
          _v1.z + _v2.z * 0.78
        );
      }
      return;
    }

    // 2. Place Mode hand-carry OR Drop Mode wrist-twist grab
    if (this.board.mode === 'place') {
      if (this.placeGrab.active && this.placeGrab.ctrl && !this.board.gameOver) {
        this._tickPlaceGrab();
      }
    } else if (this.grab.active && this.grab.ctrl && !this.board.gameOver) {
      this._tickGrab();
    }

    // 3. Thumbstick + Face Button polling (works seamlessly alongside grab)
    this._tickGamepads(dt);
  }

  _beginPlaceGrab(ctrl) {
    if (this.placeGrab.active || !this.board.nextPiece) return;
    this.placeGrab.active = true;
    this.placeGrab.ctrl = ctrl;
    this.placeGrab.origCells = this.board.nextPiece.cells.map(c => [...c]);
    this.placeGrab.lastKey = '';
    this.placeGrab.preview = null;

    // Record hand's starting orientation in board-local space
    ctrl.getWorldQuaternion(_q1);
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    this.placeGrab.refQuatLocal.copy(_invBoardQ).multiply(_q1);

    this.bs.setHeldPiece(this.board.nextPiece);
    this.bs.syncBoard(this.board);
    this.sfx.move();
    this._pulse(ctrl, 0.35, 24);
  }

  _tickPlaceGrab() {
    const ctrl = this.placeGrab.ctrl;
    ctrl.getWorldPosition(_v1);
    ctrl.getWorldQuaternion(_q1);

    // Convert hand position into boardRoot local space
    this.bs.boardRoot.worldToLocal(_v1);
    this.bs.heldGroup.position.copy(_v1);

    // Compute relative hand rotation in board-local space & snap to nearest 90-deg cube basis
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _q2.copy(_invBoardQ).multiply(_q1); // current hand quat in board-local
    _qDelta.copy(_q2).multiply(this.placeGrab.refQuatLocal.clone().invert());
    const basis = snapOrthoBasis(_qDelta);
    const snappedCells = applyBasisToCells(this.placeGrab.origCells, basis);
    basisToQuat(basis, this.bs.heldGroup.quaternion);

    // Convert local hand position to nearest well grid coordinates
    let gx = Math.round(_v1.x / CELL + (GRID_X - 1) / 2);
    let gy = Math.round((_v1.y - BASE_H) / CELL - 0.5);
    let gz = Math.round(_v1.z / CELL + (GRID_Z - 1) / 2);

    // Check if hand is over/inside the well (generous 1-cell margin around well perimeter)
    const overWell = gx >= -1 && gx <= GRID_X && gz >= -1 && gz <= GRID_Z && gy >= -1 && gy <= GRID_Y + 3;
    if (!overWell) {
      if (this.placeGrab.preview) {
        this.placeGrab.preview = null;
        this.bs.setHandPreview(null);
      }
      return;
    }

    // Clamp (gx, gy, gz) so every voxel of the rotated piece stays inside the 5x5x12 walls
    let minX = 99, maxX = -99, minY = 99, maxY = -99, minZ = 99, maxZ = -99;
    for (const [cx, cy, cz] of snappedCells) {
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;
    }
    gx = Math.max(-minX, Math.min(GRID_X - 1 - maxX, gx));
    gz = Math.max(-minZ, Math.min(GRID_Z - 1 - maxZ, gz));
    gy = Math.max(-minY, Math.min(GRID_Y - 1 - maxY, gy));

    const valid = this.board.canPlace(snappedCells, gx, gy, gz);
    let restY = gy;
    if (valid) {
      while (this.board.canPlace(snappedCells, gx, restY - 1, gz)) restY--;
    }

    const key = `${gx},${gy},${gz},${basis[0].join('')}${basis[1].join('')}`;
    if (key !== this.placeGrab.lastKey) {
      this.placeGrab.lastKey = key;
      this.sfx.move();
      this._pulse(ctrl, 0.16, 12);
    }

    const preview = { cells: snappedCells, x: gx, y: gy, z: gz, valid, restY };
    this.placeGrab.preview = preview;
    this.bs.setHandPreview(preview);
  }

  _endPlaceGrab(ctrl) {
    const p = this.placeGrab.preview;
    this.placeGrab.active = false;
    this.placeGrab.ctrl = null;
    this.placeGrab.preview = null;
    this.bs.setHeldPiece(null);
    this.bs.setHandPreview(null);

    if (p && p.valid) {
      this.board.placeAt(p.cells, p.x, p.y, p.z);
      this._pulse(ctrl, 0.75, 55);
    } else {
      // Released outside well or on blocked cell -> cleanly return piece to pedestal
      this.bs.syncBoard(this.board);
    }
  }

  _updateHitTest(frame) {
    const refSpace = this.renderer.xr.getReferenceSpace();
    if (!this.hitTestRequested) {
      this.hitTestRequested = true;
      this.session.requestReferenceSpace('viewer').then(viewerSpace => {
        if (this.session && this.session.requestHitTestSource) {
          this.session.requestHitTestSource({ space: viewerSpace }).then(src => {
            this.hitTestSource = src;
          }).catch(() => {});
        }
      }).catch(() => {});
    }

    if (this.hitTestSource && refSpace) {
      const hits = frame.getHitTestResults(this.hitTestSource);
      if (hits.length > 0) {
        const pose = hits[0].getPose(refSpace);
        if (pose) {
          this.hasHitPose = true;
          this.bs.reticle.position.set(
            pose.transform.position.x,
            pose.transform.position.y,
            pose.transform.position.z
          );
          return;
        }
      }
    }
    this.hasHitPose = false;
  }

  _tickGrab() {
    const ctrl = this.grab.ctrl;
    ctrl.getWorldPosition(_v1);
    ctrl.getWorldQuaternion(_q1);

    // Board-local position delta
    _v2.copy(_v1).sub(this.grab.refPos);
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _v2.applyQuaternion(_invBoardQ);

    // Slide horizontally across 5x5 grid
    const step = CELL * 0.92;
    let moved = false;
    if (Math.abs(_v2.x) >= step) {
      const dx = Math.sign(_v2.x);
      if (this.board.move(dx, 0, 0)) this._pulse(ctrl, 0.2, 16);
      moved = true;
    }
    if (Math.abs(_v2.z) >= step) {
      const dz = Math.sign(_v2.z);
      if (this.board.move(0, 0, dz)) this._pulse(ctrl, 0.2, 16);
      moved = true;
    }
    if (moved) {
      this.grab.refPos.copy(_v1);
    }

    // Quick downward flick = hard drop!
    if (this.grab.dropArmed && _v2.y < -0.14) {
      this.grab.dropArmed = false;
      this.board.hardDrop();
      this._pulse(ctrl, 0.75, 55);
      this.grab.refPos.copy(_v1);
      return;
    }

    // Wrist-twist 90-degree snap rotation (board-local delta quaternion)
    // qDelta = inv(boardQ) * q1 * inv(refQuat) * boardQ
    _q2.copy(this.grab.refQuat).invert();
    _qDelta.copy(_q1).multiply(_q2);
    _qDelta.premultiply(_invBoardQ).multiply(this.bs.boardRoot.quaternion);
    _euler.setFromQuaternion(_qDelta, 'XYZ');

    const thresh = Math.PI * 0.23; // ~41 degrees feels crisp and intentional
    const ax = Math.abs(_euler.x);
    const ay = Math.abs(_euler.y);
    const az = Math.abs(_euler.z);

    if (ax >= thresh || ay >= thresh || az >= thresh) {
      let axis = 'y', dir = 1;
      if (ax >= ay && ax >= az) { axis = 'x'; dir = _euler.x >= 0 ? 1 : -1; }
      else if (ay >= ax && ay >= az) { axis = 'y'; dir = _euler.y >= 0 ? 1 : -1; }
      else { axis = 'z'; dir = _euler.z >= 0 ? 1 : -1; }

      if (this.board.rotate(axis, dir)) {
        this._pulse(ctrl, 0.45, 28);
      }
      this.grab.refQuat.copy(_q1);
    }
  }

  _tickGamepads(dt) {
    this.moveCD = Math.max(0, this.moveCD - dt);
    this.rotCD = Math.max(0, this.rotCD - dt);

    const basis = this.cameraBasisOnBoard();

    for (const src of this.session.inputSources) {
      const gp = src.gamepad;
      if (!gp) continue;
      const hand = src.handedness === 'left' ? 'left' : 'right';
      const prev = this.prevBtns[hand];

      // Thumbstick axes (Quest 3 uses axes[2], axes[3])
      const ax = gp.axes.length >= 4 ? gp.axes[2] : (gp.axes[0] || 0);
      const ay = gp.axes.length >= 4 ? gp.axes[3] : (gp.axes[1] || 0);

      if (hand === 'left') {
        // Left stick: camera-relative move on (X, Z)
        if (this.moveCD <= 0 && (Math.abs(ax) > 0.55 || Math.abs(ay) > 0.55)) {
          let dx = 0, dz = 0;
          if (Math.abs(ax) >= Math.abs(ay)) {
            const s = ax > 0 ? 1 : -1;
            dx = basis.rx * s;
            dz = basis.rz * s;
          } else {
            const s = ay < 0 ? 1 : -1; // push forward = ay negative
            dx = basis.fx * s;
            dz = basis.fz * s;
          }
          if (this.board.move(dx, 0, dz)) this._pulseRight(0.15, 14);
          this.moveCD = 0.17;
        }

        // Left Stick Click (button 3): Toggle Drop Mode <-> Place Mode right inside MR!
        if (gp.buttons[3] && gp.buttons[3].pressed && !prev[3]) {
          const nextMode = this.board.mode === 'place' ? 'drop' : 'place';
          this.board.setMode(nextMode);
          this.sfx.placeBoard();
          this._pulse(this.ctrl0, 0.4, 30);
        }
        // X button (index 4): Roll 90 deg in Drop Mode (or toggle mode in Place Mode)
        if (gp.buttons[4] && gp.buttons[4].pressed && !prev[4]) {
          if (this.board.mode === 'place') {
            this.board.setMode('drop');
            this.sfx.placeBoard();
          } else {
            this._rotateCameraRoll(basis, 1);
          }
        }
        // Y button (index 5): Reposition board on table!
        if (gp.buttons[5] && gp.buttons[5].pressed && !prev[5] && this.isAR) {
          this.startPlacement();
        }
      } else {
        // Right stick: Left/Right = Yaw, Up/Down = Camera-relative Pitch
        if (this.rotCD <= 0 && (Math.abs(ax) > 0.6 || Math.abs(ay) > 0.6)) {
          if (Math.abs(ax) >= Math.abs(ay)) {
            if (this.board.rotate('y', ax > 0 ? -1 : 1)) this._pulseRight(0.35, 22);
          } else {
            this._rotateCameraPitch(basis, ay < 0 ? -1 : 1);
          }
          this.rotCD = 0.24;
        }

        // A button (index 4): Hard drop (or retry on game over)
        if (gp.buttons[4] && gp.buttons[4].pressed && !prev[4]) {
          if (this.board.gameOver) this.board.reset();
          else { this.board.hardDrop(); this._pulseRight(0.75, 55); }
        }
        // B button (index 5): Roll 90 deg
        if (gp.buttons[5] && gp.buttons[5].pressed && !prev[5]) {
          this._rotateCameraRoll(basis, -1);
        }
      }

      this.prevBtns[hand] = gp.buttons.map(b => !!b.pressed);
    }
  }

  _rotateCameraPitch(basis, dir) {
    // Rotate around the player's right axis (rx, rz)
    const axis = basis.rx !== 0 ? 'x' : 'z';
    const sign = (basis.rx !== 0 ? basis.rx : basis.rz) * dir;
    if (this.board.rotate(axis, sign)) this._pulseRight(0.35, 22);
  }

  _rotateCameraRoll(basis, dir) {
    // Rotate around the player's forward axis (fx, fz)
    const axis = basis.fx !== 0 ? 'x' : 'z';
    const sign = (basis.fx !== 0 ? basis.fx : basis.fz) * dir;
    if (this.board.rotate(axis, sign)) this._pulseRight(0.35, 22);
  }
}

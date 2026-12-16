// Quest 3 & Apple Vision Pro WebXR controller:
// - Auto-negotiates reference space ('local-floor' on Quest 3, 'local' on Vision Pro)
// - Surface hit-test placement onto kitchen island / coffee table (with instant fallback)
// - True joint-based hand tracking (thumb-tip + index-finger-tip pinch w/ hysteresis + wrist rotation)
// - Tactile 3D fingertip-poke & ray-click buttons right on the butcher-block pedestal
// - Full Quest 3 Touch controller support (Grip grab, dual thumbsticks, haptics) in parallel
import * as THREE from 'three';
import { CELL, BASE_H } from './scene.js';
import { GRID_X, GRID_Y, GRID_Z } from './board.js';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qDelta = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _invBoardQ = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();
const _snapM4 = new THREE.Matrix4();
const _raycaster = new THREE.Raycaster();

// Snap any 3D rotation quaternion to the nearest of the 24 exact orthogonal 90-degree cube rotations
function snapOrthoBasis(quat) {
  _m4.makeRotationFromQuaternion(quat);
  const e = _m4.elements;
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
    this.refType = 'local-floor';
    this.placing = false;
    this.hitTestSource = null;
    this.hitTestRequested = false;
    this.hasHitPose = false;

    // Input repeat / edge-detection state
    this.moveCD = 0;
    this.rotCD = 0;
    this.prevBtns = { left: [], right: [] };
    this.lastBtnTap = 0;

    // Joint-based bare-hand pinch state (Quest 3 hand tracking & Vision Pro)
    this.handPinch = { left: false, right: false };
    this.pokeArm = { left: true, right: true };

    // Drop Mode wrist-twist grab (controller Grip)
    this.grab = {
      active: false,
      ctrl: null,
      refPos: new THREE.Vector3(),
      refQuat: new THREE.Quaternion(),
      dropArmed: true,
    };

    // Place Mode carry state (works identically for bare-hand joint pinch OR controller Grip/Trigger!)
    this.placeGrab = {
      active: false,
      source: null, // 'hand-left' | 'hand-right' | THREE.Group (controller)
      refQuatLocal: new THREE.Quaternion(),
      origCells: null,
      lastKey: '',
      preview: null,
    };

    // Setup two WebXR controller objects (for Touch controllers + gaze/ray fallback)
    this.ctrl0 = renderer.xr.getController(0);
    this.ctrl1 = renderer.xr.getController(1);
    this._setupController(this.ctrl0);
    this._setupController(this.ctrl1);
    this.bs.scene.add(this.ctrl0, this.ctrl1);
  }

  _setupController(ctrl) {
    const tip = new THREE.Mesh(
      new THREE.SphereGeometry(0.011, 12, 12),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24 })
    );
    ctrl.add(tip);
    ctrl.userData.tip = tip;

    ctrl.addEventListener('selectstart', () => {
      if (!this.session) return;
      // If this inputSource is a real tracked hand with joints, fingerPinch() handles it with exact fingertip coords!
      if (ctrl.userData.isHand && this.hasJointPose) return;

      if (this.placing) {
        this._confirmPlacement();
        return;
      }
      // Check if pointing at one of the 3 pedestal 3D buttons
      if (this._tryRayClickButton(ctrl)) return;

      if (this.board.gameOver) {
        this.board.reset();
        this.sfx.placeBoard();
        this._pulse(ctrl, 0.5, 40);
        return;
      }
      if (this.board.mode === 'place') {
        ctrl.getWorldQuaternion(_q1);
        this._beginPlaceGrab(ctrl, _q1);
        return;
      }
      const hand = ctrl.userData.handedness;
      if (hand === 'left') {
        this.board.softDrop = true;
      } else {
        this.board.hardDrop();
        this._pulse(ctrl, 0.75, 55);
      }
    });

    ctrl.addEventListener('selectend', () => {
      if (ctrl.userData.isHand && this.hasJointPose) return;
      if (this.board.mode === 'place') {
        if (this.placeGrab.active && this.placeGrab.source === ctrl) {
          this._endPlaceGrab(ctrl);
        }
        return;
      }
      if (ctrl.userData.handedness === 'left') {
        this.board.softDrop = false;
      }
    });

    ctrl.addEventListener('squeezestart', () => {
      if (!this.session || this.placing || this.board.gameOver) return;
      if (this.board.mode === 'place') {
        ctrl.getWorldQuaternion(_q1);
        this._beginPlaceGrab(ctrl, _q1);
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
      if (this.placeGrab.active && this.placeGrab.source === ctrl) {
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
      ctrl.userData.isHand = !!e.data.hand;
      // Hide controller ray bead when using bare hands (we render fingertip beads instead!)
      if (ctrl.userData.tip) ctrl.userData.tip.visible = !e.data.hand;
    });
    ctrl.addEventListener('disconnected', () => {
      ctrl.userData.gamepad = null;
      ctrl.userData.isHand = false;
      if (this.grab.ctrl === ctrl) { this.grab.active = false; this.grab.ctrl = null; }
      if (this.placeGrab.source === ctrl) { this._endPlaceGrab(ctrl); }
    });
  }

  _tryRayClickButton(ctrl) {
    ctrl.getWorldPosition(_v1);
    ctrl.getWorldQuaternion(_q1);
    _v2.set(0, 0, -1).applyQuaternion(_q1);
    _raycaster.set(_v1, _v2);
    const meshes = this.bs.xrButtons.map(b => b.mesh);
    const hits = _raycaster.intersectObjects(meshes, false);
    if (!hits.length || hits[0].distance > 2.2) return false;
    const hitBtn = this.bs.xrButtons.find(b => b.mesh === hits[0].object);
    if (!hitBtn) return false;
    this._triggerXRButton(hitBtn.id, ctrl);
    return true;
  }

  _triggerXRButton(id, ctrl = null) {
    const now = performance.now();
    if (now - this.lastBtnTap < 420) return;
    this.lastBtnTap = now;
    if (ctrl) this._pulse(ctrl, 0.45, 30);

    if (id === 'mode') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      const next = this.board.mode === 'place' ? 'drop' : 'place';
      this.board.setMode(next);
      this.sfx.placeBoard();
    } else if (id === 'move') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      if (this.isAR) this.startPlacement();
      else {
        // In Vision Pro / VR mode, recenter the butcher block directly in front of you!
        this._placeInFrontOfHead();
        this.sfx.placeBoard();
      }
    } else if (id === 'restart') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      this.board.reset();
      this.board.paused = false;
      this.sfx.placeBoard();
    }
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
      optionalFeatures: ['hit-test', 'local-floor', 'local', 'hand-tracking'],
    };
    const session = await navigator.xr.requestSession(mode, opts);
    this.session = session;
    this.isAR = mode === 'immersive-ar';
    this.hitTestSource = null;
    this.hitTestRequested = false;
    this.hasHitPose = false;
    this.hasJointPose = false;

    // Auto-negotiate reference space (Quest 3 loves 'local-floor'; Vision Pro may prefer 'local')
    let okRef = null;
    const candidates = this.isAR ? ['local-floor', 'local', 'viewer'] : ['local', 'local-floor', 'viewer'];
    for (const t of candidates) {
      try {
        await session.requestReferenceSpace(t);
        okRef = t;
        break;
      } catch (_) {}
    }
    this.refType = okRef || 'local';
    this.renderer.xr.setReferenceSpaceType(this.refType);
    await this.renderer.xr.setSession(session);

    this.renderer.setClearColor(0x000000, this.isAR ? 0 : 1);
    this.bs.setXRMode(this.isAR);

    session.addEventListener('end', () => {
      this.session = null;
      this.placing = false;
      this.hitTestSource = null;
      this.hitTestRequested = false;
      this.handPinch.left = false;
      this.handPinch.right = false;
      this._cancelPlaceGrab();
      this.bs.reticle.visible = false;
      this.bs.handDots.left.visible = false;
      this.bs.handDots.right.visible = false;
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
      const y = this.refType === 'local' ? -0.36 : 0.85;
      this.bs.boardRoot.position.set(0, y, -0.68);
      this.bs.boardRoot.rotation.set(0, 0, 0);
      this.bs.boardRoot.visible = true;
      this.placing = false;
      this.board.paused = false;
      this.bs.syncBoard(this.board);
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

  _placeInFrontOfHead() {
    const xrCam = this.renderer.xr.getCamera();
    xrCam.getWorldPosition(_v1);
    xrCam.getWorldDirection(_v2);
    _v2.y = 0;
    if (_v2.lengthSq() < 1e-4) _v2.set(0, 0, -1);
    _v2.normalize();
    this.bs.boardRoot.position.set(
      _v1.x + _v2.x * 0.68,
      _v1.y - 0.42,
      _v1.z + _v2.z * 0.68
    );
    const dx = _v1.x - this.bs.boardRoot.position.x;
    const dz = _v1.z - this.bs.boardRoot.position.z;
    this.bs.boardRoot.rotation.set(0, Math.atan2(dx, dz), 0);
  }

  _confirmPlacement() {
    if (this.hasHitPose) {
      this.bs.boardRoot.position.copy(this.bs.reticle.position);
      const xrCam = this.renderer.xr.getCamera();
      xrCam.getWorldPosition(_v1);
      const dx = _v1.x - this.bs.boardRoot.position.x;
      const dz = _v1.z - this.bs.boardRoot.position.z;
      this.bs.boardRoot.rotation.set(0, Math.atan2(dx, dz), 0);
    } else {
      this._placeInFrontOfHead();
    }

    this.bs.reticle.visible = false;
    this.bs.boardRoot.visible = true;
    this.placing = false;
    this.board.paused = false;
    this.bs.syncBoard(this.board);
    this.sfx.placeBoard();
    this._pulseRight(0.6, 50);
    this.onStatus('playing-ar');
  }

  cameraBasisOnBoard() {
    const cam = this.session ? this.renderer.xr.getCamera() : this.camera;
    cam.getWorldDirection(_v1);
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _v1.applyQuaternion(_invBoardQ);
    _v1.y = 0;
    if (_v1.lengthSq() < 1e-5) _v1.set(0, 0, -1);
    _v1.normalize();

    let fx = 0, fz = 0;
    if (Math.abs(_v1.x) >= Math.abs(_v1.z)) fx = _v1.x >= 0 ? 1 : -1;
    else fz = _v1.z >= 0 ? 1 : -1;
    return { fx, fz, rx: -fz, rz: fx };
  }

  tick(dt, frame) {
    if (!this.session) return;

    // 1. Bare-hand joint tracking (runs in ALL states so pinch-to-place & fingertip-poke work with hands only!)
    const hands = this._tickBareHands(frame);

    // 2. Hit-test reticle update while placing onto kitchen island / coffee table
    if (this.placing && frame) {
      this._updateHitTest(frame);
      if (!this.hasHitPose) {
        const xrCam = this.renderer.xr.getCamera();
        xrCam.getWorldPosition(_v1);
        xrCam.getWorldDirection(_v2);
        _v2.y = 0;
        if (_v2.lengthSq() < 1e-4) _v2.set(0, 0, -1);
        _v2.normalize();
        this.bs.reticle.position.set(
          _v1.x + _v2.x * 0.72,
          _v1.y - 0.46,
          _v1.z + _v2.z * 0.72
        );
      }
      return;
    }

    // 3. Place Mode carry (either bare hand OR controller)
    if (this.board.mode === 'place') {
      if (this.placeGrab.active && !this.board.gameOver) {
        if (this.placeGrab.source === 'hand-left' && hands.left) {
          this._tickPlaceGrabPose(hands.left.pinchPos, hands.left.wristQuat, null);
        } else if (this.placeGrab.source === 'hand-right' && hands.right) {
          this._tickPlaceGrabPose(hands.right.pinchPos, hands.right.wristQuat, null);
        } else if (this.placeGrab.source && this.placeGrab.source.isObject3D) {
          this.placeGrab.source.getWorldPosition(_v3);
          this.placeGrab.source.getWorldQuaternion(_q1);
          this._tickPlaceGrabPose(_v3, _q1, this.placeGrab.source);
        }
      }
    } else if (this.grab.active && this.grab.ctrl && !this.board.gameOver) {
      this._tickGrab();
    }

    // 4. Touch controller thumbsticks & face buttons
    this._tickGamepads(dt);
  }

  // Reads exact thumb-tip, index-finger-tip, and wrist joint poses directly from WebXR Hand Tracking
  // (works on both Quest 3 bare hands and Apple Vision Pro!)
  _tickBareHands(frame) {
    const out = { left: null, right: null };
    this.bs.handDots.left.visible = false;
    this.bs.handDots.right.visible = false;
    if (!frame || !frame.getJointPose) return out;

    const refSpace = this.renderer.xr.getReferenceSpace();
    if (!refSpace) return out;

    let hotBtnId = null;

    for (const src of this.session.inputSources) {
      if (!src.hand) continue;
      const side = src.handedness === 'left' ? 'left' : 'right';
      const thumbJ = src.hand.get('thumb-tip');
      const indexJ = src.hand.get('index-finger-tip');
      const wristJ = src.hand.get('wrist');
      if (!thumbJ || !indexJ) continue;

      const pt = frame.getJointPose(thumbJ, refSpace);
      const pi = frame.getJointPose(indexJ, refSpace);
      if (!pt || !pi) continue;
      this.hasJointPose = true;

      const pw = wristJ ? frame.getJointPose(wristJ, refSpace) : null;
      const tp = pt.transform.position;
      const ip = pi.transform.position;
      const dist = Math.hypot(tp.x - ip.x, tp.y - ip.y, tp.z - ip.z);

      // Hysteresis pinch threshold: 2.4 cm to engage, 4.0 cm to release (prevents accidental drops!)
      const wasPinched = this.handPinch[side];
      const nowPinched = wasPinched ? dist < 0.040 : dist < 0.024;
      this.handPinch[side] = nowPinched;

      const pinchPos = new THREE.Vector3((tp.x + ip.x) * 0.5, (tp.y + ip.y) * 0.5, (tp.z + ip.z) * 0.5);
      const indexPos = new THREE.Vector3(ip.x, ip.y, ip.z);
      const wristQuat = pw
        ? new THREE.Quaternion(pw.transform.orientation.x, pw.transform.orientation.y, pw.transform.orientation.z, pw.transform.orientation.w)
        : new THREE.Quaternion(pi.transform.orientation.x, pi.transform.orientation.y, pi.transform.orientation.z, pi.transform.orientation.w);

      out[side] = { pinchPos, indexPos, wristQuat, pinched: nowPinched };

      // Show glowing fingertip bead (gold while pinched, cyan when open)
      const dot = this.bs.handDots[side];
      dot.visible = true;
      dot.position.copy(nowPinched ? pinchPos : indexPos);
      dot.material.color.setHex(nowPinched ? 0xfbbf24 : 0x38bdf8);
      dot.scale.setScalar(nowPinched ? 1.35 : 1.0);

      // Check fingertip poke on the 3 pedestal 3D buttons (when not holding a block & not placing)
      if (!this.placing && !this.placeGrab.active) {
        let touchingAny = false;
        for (const btn of this.bs.xrButtons) {
          btn.mesh.getWorldPosition(_v1);
          const bd = indexPos.distanceTo(_v1);
          if (bd < 0.065) hotBtnId = btn.id;
          if (bd < 0.036) {
            touchingAny = true;
            if (this.pokeArm[side]) {
              this.pokeArm[side] = false;
              this._triggerXRButton(btn.id);
            }
          }
        }
        if (!touchingAny) this.pokeArm[side] = true;
      }

      // Pinch edges!
      const srcKey = 'hand-' + side;
      if (nowPinched && !wasPinched) {
        if (this.placing) {
          this._confirmPlacement();
        } else if (this.board.gameOver) {
          this.board.reset();
          this.sfx.placeBoard();
        } else if (this.board.mode === 'place' && !this.placeGrab.active) {
          this._beginPlaceGrab(srcKey, wristQuat);
        } else if (this.board.mode === 'drop') {
          // In Drop Mode with bare hands: right pinch = hard drop, left pinch = rotate yaw
          if (side === 'right') this.board.hardDrop();
          else this.board.rotate('y', 1);
        }
      } else if (!nowPinched && wasPinched) {
        if (this.placeGrab.active && this.placeGrab.source === srcKey) {
          this._endPlaceGrab(null);
        }
      }
    }

    this.bs.setXRButtonHot(hotBtnId);
    return out;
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

  _beginPlaceGrab(source, worldQuat) {
    if (this.placeGrab.active || !this.board.nextPiece) return;
    this.placeGrab.active = true;
    this.placeGrab.source = source;
    this.placeGrab.origCells = this.board.nextPiece.cells.map(c => [...c]);
    this.placeGrab.lastKey = '';
    this.placeGrab.preview = null;

    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    this.placeGrab.refQuatLocal.copy(_invBoardQ).multiply(worldQuat);

    this.bs.setHeldPiece(this.board.nextPiece);
    this.bs.syncBoard(this.board);
    this.sfx.move();
    if (source && source.isObject3D) this._pulse(source, 0.35, 24);
  }

  _tickPlaceGrabPose(worldPos, worldQuat, ctrlForHaptics) {
    _v1.copy(worldPos);
    this.bs.boardRoot.worldToLocal(_v1);
    this.bs.heldGroup.position.copy(_v1);

    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _q2.copy(_invBoardQ).multiply(worldQuat);
    _qDelta.copy(_q2).multiply(this.placeGrab.refQuatLocal.clone().invert());
    const basis = snapOrthoBasis(_qDelta);
    const snappedCells = applyBasisToCells(this.placeGrab.origCells, basis);
    basisToQuat(basis, this.bs.heldGroup.quaternion);

    let gx = Math.round(_v1.x / CELL + (GRID_X - 1) / 2);
    let gy = Math.round((_v1.y - BASE_H) / CELL - 0.5);
    let gz = Math.round(_v1.z / CELL + (GRID_Z - 1) / 2);

    const overWell = gx >= -1 && gx <= GRID_X && gz >= -1 && gz <= GRID_Z && gy >= -1 && gy <= GRID_Y + 3;
    if (!overWell) {
      if (this.placeGrab.preview) {
        this.placeGrab.preview = null;
        this.bs.setHandPreview(null);
      }
      return;
    }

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
      if (ctrlForHaptics) this._pulse(ctrlForHaptics, 0.16, 12);
    }

    const preview = { cells: snappedCells, x: gx, y: gy, z: gz, valid, restY };
    this.placeGrab.preview = preview;
    this.bs.setHandPreview(preview);
  }

  _cancelPlaceGrab() {
    this.placeGrab.active = false;
    this.placeGrab.source = null;
    this.placeGrab.preview = null;
    this.bs.setHeldPiece(null);
    this.bs.setHandPreview(null);
  }

  _endPlaceGrab(ctrl) {
    const p = this.placeGrab.preview;
    this._cancelPlaceGrab();

    if (p && p.valid) {
      this.board.placeAt(p.cells, p.x, p.y, p.z);
      if (ctrl) this._pulse(ctrl, 0.75, 55);
    } else {
      this.bs.syncBoard(this.board);
    }
  }

  _tickGrab() {
    const ctrl = this.grab.ctrl;
    ctrl.getWorldPosition(_v1);
    ctrl.getWorldQuaternion(_q1);

    _v2.copy(_v1).sub(this.grab.refPos);
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _v2.applyQuaternion(_invBoardQ);

    const step = CELL * 0.92;
    let moved = false;
    if (Math.abs(_v2.x) >= step) {
      if (this.board.move(Math.sign(_v2.x), 0, 0)) this._pulse(ctrl, 0.2, 16);
      moved = true;
    }
    if (Math.abs(_v2.z) >= step) {
      if (this.board.move(0, 0, Math.sign(_v2.z))) this._pulse(ctrl, 0.2, 16);
      moved = true;
    }
    if (moved) this.grab.refPos.copy(_v1);

    if (this.grab.dropArmed && _v2.y < -0.14) {
      this.grab.dropArmed = false;
      this.board.hardDrop();
      this._pulse(ctrl, 0.75, 55);
      this.grab.refPos.copy(_v1);
      return;
    }

    _q2.copy(this.grab.refQuat).invert();
    _qDelta.copy(_q1).multiply(_q2);
    _qDelta.premultiply(_invBoardQ).multiply(this.bs.boardRoot.quaternion);
    _euler.setFromQuaternion(_qDelta, 'XYZ');

    const thresh = Math.PI * 0.23;
    const ax = Math.abs(_euler.x), ay = Math.abs(_euler.y), az = Math.abs(_euler.z);
    if (ax >= thresh || ay >= thresh || az >= thresh) {
      let axis = 'y', dir = 1;
      if (ax >= ay && ax >= az) { axis = 'x'; dir = _euler.x >= 0 ? 1 : -1; }
      else if (ay >= ax && ay >= az) { axis = 'y'; dir = _euler.y >= 0 ? 1 : -1; }
      else { axis = 'z'; dir = _euler.z >= 0 ? 1 : -1; }
      if (this.board.rotate(axis, dir)) this._pulse(ctrl, 0.45, 28);
      this.grab.refQuat.copy(_q1);
    }
  }

  _tickGamepads(dt) {
    this.moveCD = Math.max(0, this.moveCD - dt);
    this.rotCD = Math.max(0, this.rotCD - dt);
    const basis = this.cameraBasisOnBoard();

    for (const src of this.session.inputSources) {
      const gp = src.gamepad;
      if (!gp || src.hand) continue; // skip bare hands here
      const hand = src.handedness === 'left' ? 'left' : 'right';
      const prev = this.prevBtns[hand];

      const ax = gp.axes.length >= 4 ? gp.axes[2] : (gp.axes[0] || 0);
      const ay = gp.axes.length >= 4 ? gp.axes[3] : (gp.axes[1] || 0);

      if (hand === 'left') {
        if (this.moveCD <= 0 && (Math.abs(ax) > 0.55 || Math.abs(ay) > 0.55)) {
          let dx = 0, dz = 0;
          if (Math.abs(ax) >= Math.abs(ay)) {
            const s = ax > 0 ? 1 : -1;
            dx = basis.rx * s; dz = basis.rz * s;
          } else {
            const s = ay < 0 ? 1 : -1;
            dx = basis.fx * s; dz = basis.fz * s;
          }
          if (this.board.move(dx, 0, dz)) this._pulseRight(0.15, 14);
          this.moveCD = 0.17;
        }
        if (gp.buttons[3] && gp.buttons[3].pressed && !prev[3]) {
          this._triggerXRButton('mode', this.ctrl0);
        }
        if (gp.buttons[4] && gp.buttons[4].pressed && !prev[4]) {
          if (this.board.mode === 'place') this._triggerXRButton('mode', this.ctrl0);
          else this._rotateCameraRoll(basis, 1);
        }
        if (gp.buttons[5] && gp.buttons[5].pressed && !prev[5]) {
          this._triggerXRButton('move', this.ctrl0);
        }
      } else {
        if (this.rotCD <= 0 && (Math.abs(ax) > 0.6 || Math.abs(ay) > 0.6)) {
          if (Math.abs(ax) >= Math.abs(ay)) {
            if (this.board.rotate('y', ax > 0 ? -1 : 1)) this._pulseRight(0.35, 22);
          } else {
            this._rotateCameraPitch(basis, ay < 0 ? -1 : 1);
          }
          this.rotCD = 0.24;
        }
        if (gp.buttons[4] && gp.buttons[4].pressed && !prev[4]) {
          if (this.board.gameOver) this.board.reset();
          else { this.board.hardDrop(); this._pulseRight(0.75, 55); }
        }
        if (gp.buttons[5] && gp.buttons[5].pressed && !prev[5]) {
          this._rotateCameraRoll(basis, -1);
        }
      }

      this.prevBtns[hand] = gp.buttons.map(b => !!b.pressed);
    }
  }

  _rotateCameraPitch(basis, dir) {
    const axis = basis.rx !== 0 ? 'x' : 'z';
    const sign = (basis.rx !== 0 ? basis.rx : basis.rz) * dir;
    if (this.board.rotate(axis, sign)) this._pulseRight(0.35, 22);
  }

  _rotateCameraRoll(basis, dir) {
    const axis = basis.fx !== 0 ? 'x' : 'z';
    const sign = (basis.fx !== 0 ? basis.fx : basis.fz) * dir;
    if (this.board.rotate(axis, sign)) this._pulseRight(0.35, 22);
  }
}

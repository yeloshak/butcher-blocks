// Quest 3 & Apple Vision Pro WebXR controller (v0.6):
// - Reads live frame.getViewerPose() directly for Vision Pro placement (exact arm's-reach distance!)
// - Auto-orbits scoreboard, Next-Block pedestal & 3D buttons around the well (freezes when hand approaches!)
// - Rock-solid bare-hand pinch: 95ms release debounce, 380ms tracking-loss grace, freeze-on-loosening,
//   and 120ms pre-release pose commit so opening your fingers NEVER shifts or twists the block on drop!
// - Symmetric angle-axis 90-deg wrist ratchet + persistent orientation + 15-step Undo
import * as THREE from 'three';
import { CELL, BASE_H } from './scene.js';
import { GRID_X, GRID_Y, GRID_Z } from './board.js';
import { rotateCells } from './pieces.js';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _headPos = new THREE.Vector3();
const _headFwd = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qInv = new THREE.Quaternion();
const _qDelta = new THREE.Quaternion();
const _invBoardQ = new THREE.Quaternion();
const _raycaster = new THREE.Raycaster();

function extractDominantAxisAngle(q) {
  let x = q.x, y = q.y, z = q.z, w = q.w;
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  w = Math.max(-1, Math.min(1, w));
  const angle = 2 * Math.acos(w);
  const s = Math.sqrt(Math.max(1e-8, 1 - w * w));
  const ax = x / s, ay = y / s, az = z / s;
  const absX = Math.abs(ax), absY = Math.abs(ay), absZ = Math.abs(az);

  let axis = 'y', dir = 1, mag = absY;
  if (absX >= absY && absX >= absZ) { axis = 'x'; dir = ax >= 0 ? 1 : -1; mag = absX; }
  else if (absY >= absX && absY >= absZ) { axis = 'y'; dir = ay >= 0 ? 1 : -1; mag = absY; }
  else { axis = 'z'; dir = az >= 0 ? 1 : -1; mag = absZ; }

  return { angle, axis, dir, mag };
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
    this.needsVRPlace = false;
    this.hitTestSource = null;
    this.hitTestRequested = false;
    this.hasHitPose = false;
    this.hasJointPose = false;
    this.lastFrame = null;

    this.moveCD = 0;
    this.rotCD = 0;
    this.prevBtns = { left: [], right: [] };
    this.lastBtnTap = 0;

    // Bare-hand tracking state (strict per-hand ownership + debounce + grace timers)
    this.handState = {
      left:  { pinched: false, openSince: 0, lastSeen: 0, dist: 1, pinchPos: new THREE.Vector3(), indexPos: new THREE.Vector3(), wristQuat: new THREE.Quaternion() },
      right: { pinched: false, openSince: 0, lastSeen: 0, dist: 1, pinchPos: new THREE.Vector3(), indexPos: new THREE.Vector3(), wristQuat: new THREE.Quaternion() },
    };
    this.pokeArm = { left: true, right: true };

    // Drop Mode wrist-twist grab (controller Grip)
    this.grab = {
      active: false,
      ctrl: null,
      refPos: new THREE.Vector3(),
      refQuatLocal: new THREE.Quaternion(),
      rotLockUntil: 0,
      dropArmed: true,
    };

    // Place Mode carry state with pre-release anti-jitter history
    this.placeGrab = {
      active: false,
      source: null, // 'hand-left' | 'hand-right' | THREE.Group (controller)
      refQuatLocal: new THREE.Quaternion(),
      workingCells: null,
      color: 0xffffff,
      rotLockUntil: 0,
      lastKey: '',
      preview: null,
      frozen: false,
      history: [], // rolling 400ms buffer of { t, preview, cells }
    };

    this.ctrl0 = renderer.xr.getController(0);
    this.ctrl1 = renderer.xr.getController(1);
    this._setupController(this.ctrl0);
    this._setupController(this.ctrl1);
    this.bs.scene.add(this.ctrl0, this.ctrl1);
  }

  _hasBareHands() {
    if (!this.session) return false;
    for (const s of this.session.inputSources) {
      if (s.hand) return true;
    }
    return false;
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
      // Never race joint-based bare-hand tracking!
      if ((ctrl.userData.isHand || this._hasBareHands()) && this.hasJointPose) return;

      if (this.placing) {
        this._confirmPlacement(this.lastFrame);
        return;
      }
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
      if (ctrl.userData.handedness === 'left') {
        this.board.softDrop = true;
      } else {
        this.board.hardDrop();
        this._pulse(ctrl, 0.75, 55);
      }
    });

    ctrl.addEventListener('selectend', () => {
      if ((ctrl.userData.isHand || this._hasBareHands()) && this.hasJointPose) return;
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
      if (ctrl.userData.isHand && this.hasJointPose) return;
      if (this.board.mode === 'place') {
        ctrl.getWorldQuaternion(_q1);
        this._beginPlaceGrab(ctrl, _q1);
        return;
      }
      this.grab.active = true;
      this.grab.ctrl = ctrl;
      ctrl.getWorldPosition(this.grab.refPos);
      ctrl.getWorldQuaternion(_q1);
      this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
      this.grab.refQuatLocal.copy(_invBoardQ).multiply(_q1);
      this.grab.rotLockUntil = 0;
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
    if (!hits.length || hits[0].distance > 2.4) return false;
    const hitBtn = this.bs.xrButtons.find(b => b.mesh === hits[0].object);
    if (!hitBtn) return false;
    this._triggerXRButton(hitBtn.id, ctrl);
    return true;
  }

  _triggerXRButton(id, ctrl = null) {
    const now = performance.now();
    if (now - this.lastBtnTap < 340) return;
    this.lastBtnTap = now;
    if (ctrl) this._pulse(ctrl, 0.45, 30);

    if (id === 'undo') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      if (!this.board.undo()) this.sfx.move();
    } else if (id === 'mode') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      const next = this.board.mode === 'place' ? 'drop' : 'place';
      this.board.setMode(next);
      try { localStorage.setItem('bb-mode', next); } catch (_) {}
      this.sfx.placeBoard();
    } else if (id === 'move') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      if (this.isAR) this.startPlacement();
      else {
        this._placeInFrontOfHead(this.lastFrame);
        this.sfx.placeBoard();
      }
    } else if (id === 'restart') {
      if (this.placeGrab.active) this._cancelPlaceGrab();
      this.board.reset();
      this.board.paused = false;
      this.sfx.placeBoard();
    } else if (id === 'rotY') {
      this._rotateActiveOrNext('y', 1);
    } else if (id === 'rotX') {
      const b = this.cameraBasisOnBoard();
      const axis = b.rx !== 0 ? 'x' : 'z';
      const sign = b.rx !== 0 ? b.rx : b.rz;
      this._rotateActiveOrNext(axis, sign);
    } else if (id === 'rotZ') {
      const b = this.cameraBasisOnBoard();
      const axis = b.fx !== 0 ? 'x' : 'z';
      const sign = b.fx !== 0 ? b.fx : b.fz;
      this._rotateActiveOrNext(axis, sign);
    }
  }

  _rotateActiveOrNext(axis, dir) {
    if (this.placeGrab.active && this.placeGrab.workingCells) {
      this.placeGrab.workingCells = rotateCells(this.placeGrab.workingCells, axis, dir);
      this.bs.updateHeldCells(this.placeGrab.workingCells, this.placeGrab.color);
      this.sfx.rotate();
      return;
    }
    if (this.board.mode === 'place') {
      this.board.rotateNext(axis, dir);
    } else {
      this.board.rotate(axis, dir);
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

  // Reads the TRUE live head position & horizontal forward direction from WebXR frame.getViewerPose()
  // (never reads stale desktop camera before first render!)
  _getHeadPose(frame, outPos, outFwd) {
    const rs = this.renderer.xr.getReferenceSpace();
    if (frame && rs) {
      const vp = frame.getViewerPose(rs);
      if (vp) {
        const t = vp.transform;
        outPos.set(t.position.x, t.position.y, t.position.z);
        _q1.set(t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w);
        outFwd.set(0, 0, -1).applyQuaternion(_q1);
        outFwd.y = 0;
        if (outFwd.lengthSq() < 1e-4) outFwd.set(0, 0, -1);
        outFwd.normalize();
        return true;
      }
    }
    const xrCam = this.renderer.xr.getCamera();
    xrCam.getWorldPosition(outPos);
    xrCam.getWorldDirection(outFwd);
    outFwd.y = 0;
    if (outFwd.lengthSq() < 1e-4) outFwd.set(0, 0, -1);
    outFwd.normalize();
    return false;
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
    this.needsVRPlace = false;
    this.lastFrame = null;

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

    this.renderer.setClearColor(this.isAR ? 0x000000 : 0x142033, this.isAR ? 0 : 1);
    this.bs.setXRMode(true, this.isAR);

    session.addEventListener('end', () => {
      this.session = null;
      this.placing = false;
      this.needsVRPlace = false;
      this.hitTestSource = null;
      this.hitTestRequested = false;
      this.lastFrame = null;
      this.handState.left.pinched = false;
      this.handState.right.pinched = false;
      this._cancelPlaceGrab();
      this.bs.reticle.visible = false;
      this.bs.handDots.left.visible = false;
      this.bs.handDots.right.visible = false;
      this.bs.boardRoot.visible = true;
      this.bs.boardRoot.position.set(0, 0, 0);
      this.bs.boardRoot.rotation.set(0, 0, 0);
      this.bs.orbitWing.rotation.y = 0;
      this.bs.wingAngle = 0;
      this.bs.setXRMode(false, false);
      this.renderer.setClearColor(0x0f172a, 1);
      this.board.paused = false;
      this.bs.syncBoard(this.board);
      this.onStatus('desktop');
    });

    if (this.isAR) {
      this.startPlacement();
    } else {
      // Wait for first real viewerPose frame so Vision Pro spawns right at arm's reach!
      this.needsVRPlace = true;
      this.placing = false;
      this.board.paused = false;
      this.bs.boardRoot.visible = true;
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

  _placeInFrontOfHead(frame) {
    this._getHeadPose(frame, _headPos, _headFwd);
    // 54 cm (21 inches) directly in front of your face, 30 cm below eye level — ideal arm's reach on Vision Pro!
    this.bs.boardRoot.position.set(
      _headPos.x + _headFwd.x * 0.54,
      _headPos.y - 0.30,
      _headPos.z + _headFwd.z * 0.54
    );
    const dx = _headPos.x - this.bs.boardRoot.position.x;
    const dz = _headPos.z - this.bs.boardRoot.position.z;
    this.bs.boardRoot.rotation.set(0, Math.atan2(dx, dz), 0);
    this.bs.orbitWing.rotation.y = 0;
    this.bs.wingAngle = 0;
  }

  _confirmPlacement(frame) {
    if (this.hasHitPose) {
      this._getHeadPose(frame, _headPos, _headFwd);
      this.bs.boardRoot.position.copy(this.bs.reticle.position);
      const dx = _headPos.x - this.bs.boardRoot.position.x;
      const dz = _headPos.z - this.bs.boardRoot.position.z;
      this.bs.boardRoot.rotation.set(0, Math.atan2(dx, dz), 0);
      this.bs.orbitWing.rotation.y = 0;
      this.bs.wingAngle = 0;
    } else {
      this._placeInFrontOfHead(frame);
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
    if (this.session && this.lastFrame) {
      this._getHeadPose(this.lastFrame, _headPos, _v1);
    } else {
      const cam = this.session ? this.renderer.xr.getCamera() : this.camera;
      cam.getWorldDirection(_v1);
    }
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
    this.lastFrame = frame || this.lastFrame;

    // On Vision Pro / VR, place the board using the TRUE first viewerPose (never stale desktop camera!)
    if (this.needsVRPlace && frame) {
      const rs = this.renderer.xr.getReferenceSpace();
      if (rs && frame.getViewerPose(rs)) {
        this.needsVRPlace = false;
        this._placeInFrontOfHead(frame);
        this.sfx.placeBoard();
      }
    }

    // 1. Bare-hand joint tracking (Quest 3 & Vision Pro)
    const { hands, nearWing } = this._tickBareHands(frame);

    // 2. Smoothly orbit scoreboard, Next-Block pedestal & buttons to face player as you walk 360° around the island!
    if (!this.placing && frame) {
      this._getHeadPose(frame, _headPos, _headFwd);
      const lockWing = this.placeGrab.active || nearWing;
      this.bs.updateWingFacing(_headPos, dt, lockWing);
    }

    // 3. Hit-test reticle while placing on kitchen island / coffee table
    if (this.placing && frame) {
      this._updateHitTest(frame);
      if (!this.hasHitPose) {
        this._getHeadPose(frame, _headPos, _headFwd);
        this.bs.reticle.position.set(
          _headPos.x + _headFwd.x * 0.62,
          _headPos.y - 0.36,
          _headPos.z + _headFwd.z * 0.62
        );
      }
      return;
    }

    // 4. Place Mode carry (bare hand OR controller)
    if (this.board.mode === 'place') {
      if (this.placeGrab.active && !this.board.gameOver) {
        if (this.placeGrab.source === 'hand-left') {
          if (hands.left) this._tickPlaceGrabPose(hands.left.pinchPos, hands.left.wristQuat, null, hands.left.dist);
        } else if (this.placeGrab.source === 'hand-right') {
          if (hands.right) this._tickPlaceGrabPose(hands.right.pinchPos, hands.right.wristQuat, null, hands.right.dist);
        } else if (this.placeGrab.source && this.placeGrab.source.isObject3D) {
          this.placeGrab.source.getWorldPosition(_v3);
          this.placeGrab.source.getWorldQuaternion(_q1);
          this._tickPlaceGrabPose(_v3, _q1, this.placeGrab.source, 0);
        }
      }
    } else if (this.grab.active && this.grab.ctrl && !this.board.gameOver) {
      this._tickGrab();
    }

    // 5. Touch controller thumbsticks & face buttons
    this._tickGamepads(dt);
  }

  _tickBareHands(frame) {
    const out = { left: null, right: null };
    let nearWing = false;
    this.bs.handDots.left.visible = false;
    this.bs.handDots.right.visible = false;
    if (!frame || !frame.getJointPose) return { hands: out, nearWing };

    const refSpace = this.renderer.xr.getReferenceSpace();
    if (!refSpace) return { hands: out, nearWing };

    const now = performance.now();
    let hotBtnId = null;
    const seen = { left: false, right: false };

    // Get pedestal & button deck world centers for wing-lock proximity check
    this.bs.nextAnchor.getWorldPosition(_v2);
    this.bs.hudMesh.getWorldPosition(_v3);

    for (const src of this.session.inputSources) {
      if (!src.hand) continue;
      if (src.handedness !== 'left' && src.handedness !== 'right') continue;
      const side = src.handedness;
      const thumbJ = src.hand.get('thumb-tip');
      const indexJ = src.hand.get('index-finger-tip');
      const wristJ = src.hand.get('wrist');
      if (!thumbJ || !indexJ) continue;

      const pt = frame.getJointPose(thumbJ, refSpace);
      const pi = frame.getJointPose(indexJ, refSpace);
      if (!pt || !pi) continue;
      this.hasJointPose = true;
      seen[side] = true;

      const pw = wristJ ? frame.getJointPose(wristJ, refSpace) : null;
      const tp = pt.transform.position;
      const ip = pi.transform.position;
      const dist = Math.hypot(tp.x - ip.x, tp.y - ip.y, tp.z - ip.z);

      const hs = this.handState[side];
      hs.lastSeen = now;
      hs.dist = dist;
      hs.pinchPos.set((tp.x + ip.x) * 0.5, (tp.y + ip.y) * 0.5, (tp.z + ip.z) * 0.5);
      hs.indexPos.set(ip.x, ip.y, ip.z);
      if (pw) {
        hs.wristQuat.set(pw.transform.orientation.x, pw.transform.orientation.y, pw.transform.orientation.z, pw.transform.orientation.w);
      } else {
        hs.wristQuat.set(pi.transform.orientation.x, pi.transform.orientation.y, pi.transform.orientation.z, pi.transform.orientation.w);
      }

      // Freeze orbitWing whenever either hand approaches the pedestal or button deck (< 24 cm)
      if (hs.indexPos.distanceTo(_v2) < 0.24 || hs.indexPos.distanceTo(_v3) < 0.24) {
        nearWing = true;
      }

      // Debounced pinch state machine:
      // - Engage immediately when fingertips touch (< 2.3 cm)
      // - Release ONLY after fingertips stay open (> 4.4 cm) continuously for 95 ms (kills 1-frame camera flickers!)
      const wasPinched = hs.pinched;
      if (!wasPinched) {
        if (dist < 0.023) {
          hs.pinched = true;
          hs.openSince = 0;
        }
      } else {
        if (dist > 0.044) {
          if (!hs.openSince) hs.openSince = now;
          if (now - hs.openSince >= 95) {
            hs.pinched = false;
            hs.openSince = 0;
          }
        } else {
          hs.openSince = 0;
        }
      }

      const nowPinched = hs.pinched;
      out[side] = hs;

      const dot = this.bs.handDots[side];
      dot.visible = true;
      dot.position.copy(nowPinched ? hs.pinchPos : hs.indexPos);
      // Green = pinched & frozen-for-release, Gold = pinched & carrying, Cyan = open
      const holdingThis = this.placeGrab.active && this.placeGrab.source === ('hand-' + side);
      const loosening = holdingThis && dist >= 0.026;
      dot.material.color.setHex(loosening ? 0x4ade80 : nowPinched ? 0xfbbf24 : 0x38bdf8);
      dot.scale.setScalar(nowPinched ? 1.35 : 1.0);

      // Fingertip poke on 2-row 3D button deck (never fires on the hand currently holding a block)
      let hoveringButton = false;
      if (!this.placing && !holdingThis) {
        let touchingAny = false;
        for (const btn of this.bs.xrButtons) {
          btn.mesh.getWorldPosition(_v1);
          const bd = hs.indexPos.distanceTo(_v1);
          if (bd < 0.068) { hotBtnId = btn.id; hoveringButton = true; }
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

      // Pinch edges (strict single-hand ownership!)
      const srcKey = 'hand-' + side;
      if (nowPinched && !wasPinched) {
        if (this.placing) {
          this._confirmPlacement(frame);
        } else if (hoveringButton) {
          // Don't accidentally grab a block while poking a button
        } else if (this.board.gameOver) {
          this.board.reset();
          this.sfx.placeBoard();
        } else if (this.board.mode === 'place') {
          if (!this.placeGrab.active) {
            this._beginPlaceGrab(srcKey, hs.wristQuat);
          } else if (this.placeGrab.source !== srcKey) {
            // Off-hand pinch = clean Yaw +90 spin, ONLY when hands are clearly separated (> 18 cm) so hands never confuse each other
            const other = this.handState[side === 'left' ? 'right' : 'left'];
            if (hs.pinchPos.distanceTo(other.pinchPos) > 0.18) {
              this._rotateActiveOrNext('y', 1);
            }
          }
        } else if (this.board.mode === 'drop') {
          if (side === 'right') this.board.hardDrop();
          else this.board.rotate('y', 1);
        }
      } else if (!nowPinched && wasPinched) {
        if (this.placeGrab.active && this.placeGrab.source === srcKey) {
          this._endPlaceGrab(null);
        }
      }
    }

    // Tracking-loss grace period: only drop a held hand-piece if that hand vanished for > 380 ms
    for (const side of ['left', 'right']) {
      if (seen[side]) continue;
      const hs = this.handState[side];
      if (hs.pinched && now - hs.lastSeen > 380) {
        hs.pinched = false;
        hs.openSince = 0;
        if (this.placeGrab.active && this.placeGrab.source === ('hand-' + side)) {
          this._endPlaceGrab(null);
        }
      }
    }

    this.bs.setXRButtonHot(hotBtnId);
    return { hands: out, nearWing };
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
    this.placeGrab.workingCells = this.board.nextPiece.cells.map(c => [...c]);
    this.placeGrab.color = this.board.nextPiece.color;
    this.placeGrab.rotLockUntil = performance.now() + 160;
    this.placeGrab.lastKey = '';
    this.placeGrab.preview = null;
    this.placeGrab.frozen = false;
    this.placeGrab.history = [];

    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    this.placeGrab.refQuatLocal.copy(_invBoardQ).multiply(worldQuat);

    this.bs.setHeldPiece({ cells: this.placeGrab.workingCells, color: this.placeGrab.color });
    this.bs.syncBoard(this.board);
    this.sfx.move();
    if (source && source.isObject3D) this._pulse(source, 0.35, 24);
  }

  _tickPlaceGrabPose(worldPos, worldQuat, ctrlForHaptics, pinchDist = 0) {
    const now = performance.now();

    // ANTI-JITTER FREEZE: the instant bare fingers start parting (dist >= 2.6 cm),
    // FREEZE rotation & grid position so releasing your fingers NEVER shifts or twists the piece!
    if (!ctrlForHaptics && pinchDist >= 0.026) {
      this.placeGrab.frozen = true;
      return;
    }
    this.placeGrab.frozen = false;

    _v1.copy(worldPos);
    this.bs.boardRoot.worldToLocal(_v1);
    this.bs.heldGroup.position.copy(_v1);

    // Symmetric angle-axis 90-degree wrist ratchet
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _q2.copy(_invBoardQ).multiply(worldQuat);
    _qInv.copy(this.placeGrab.refQuatLocal).invert();
    _qDelta.copy(_q2).multiply(_qInv);

    const { angle, axis, dir, mag } = extractDominantAxisAngle(_qDelta);
    if (now >= this.placeGrab.rotLockUntil && angle >= 0.74 && mag >= 0.70) {
      this.placeGrab.workingCells = rotateCells(this.placeGrab.workingCells, axis, dir);
      this.bs.updateHeldCells(this.placeGrab.workingCells, this.placeGrab.color);
      this.placeGrab.refQuatLocal.copy(_q2);
      this.placeGrab.rotLockUntil = now + 200;
      this.sfx.rotate();
      if (ctrlForHaptics) this._pulse(ctrlForHaptics, 0.45, 28);
    }

    const snappedCells = this.placeGrab.workingCells;
    let gx = Math.round(_v1.x / CELL + (GRID_X - 1) / 2);
    let gy = Math.round((_v1.y - BASE_H) / CELL - 0.5);
    let gz = Math.round(_v1.z / CELL + (GRID_Z - 1) / 2);

    const overWell = gx >= -1 && gx <= GRID_X && gz >= -1 && gz <= GRID_Z && gy >= -1 && gy <= GRID_Y + 3;
    if (!overWell) {
      if (this.placeGrab.preview) {
        this.placeGrab.preview = null;
        this.bs.setHandPreview(null);
      }
      this._pushGrabHistory(now, null, snappedCells);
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

    const key = `${gx},${gy},${gz},${snappedCells.map(c => c.join('')).join('|')}`;
    if (key !== this.placeGrab.lastKey) {
      this.placeGrab.lastKey = key;
      this.sfx.move();
      if (ctrlForHaptics) this._pulse(ctrlForHaptics, 0.16, 12);
    }

    const preview = { cells: snappedCells.map(c => [...c]), x: gx, y: gy, z: gz, valid, restY };
    this.placeGrab.preview = preview;
    this.bs.setHandPreview(preview);
    this._pushGrabHistory(now, preview, snappedCells);
  }

  _pushGrabHistory(now, preview, cells) {
    this.placeGrab.history.push({
      t: now,
      preview: preview ? { ...preview, cells: preview.cells.map(c => [...c]) } : null,
      cells: cells.map(c => [...c]),
    });
    while (this.placeGrab.history.length > 2 && now - this.placeGrab.history[0].t > 450) {
      this.placeGrab.history.shift();
    }
  }

  _cancelPlaceGrab() {
    this.placeGrab.active = false;
    this.placeGrab.source = null;
    this.placeGrab.workingCells = null;
    this.placeGrab.preview = null;
    this.placeGrab.frozen = false;
    this.placeGrab.history = [];
    this.bs.setHeldPiece(null);
    this.bs.setHandPreview(null);
  }

  _endPlaceGrab(ctrl) {
    // Pick the steady pre-release snapshot (~110 ms before release) for bare hands so finger-opening never shifts the drop!
    const now = performance.now();
    let chosenPreview = this.placeGrab.preview;
    let chosenCells = this.placeGrab.workingCells;
    if (!ctrl && this.placeGrab.history.length > 0) {
      const targetT = now - 110;
      let snap = this.placeGrab.history[0];
      for (const h of this.placeGrab.history) {
        if (h.t <= targetT) snap = h;
      }
      if (snap) {
        chosenPreview = snap.preview;
        chosenCells = snap.cells;
      }
    }

    this._cancelPlaceGrab();

    if (chosenPreview && chosenPreview.valid) {
      this.board.placeAt(chosenPreview.cells, chosenPreview.x, chosenPreview.y, chosenPreview.z);
      if (ctrl) this._pulse(ctrl, 0.75, 55);
    } else {
      if (chosenCells && this.board.nextPiece) {
        this.board.nextPiece.cells = chosenCells.map(c => [...c]);
      }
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

    _q2.copy(_invBoardQ).multiply(_q1);
    _qInv.copy(this.grab.refQuatLocal).invert();
    _qDelta.copy(_q2).multiply(_qInv);
    const now = performance.now();
    const { angle, axis, dir, mag } = extractDominantAxisAngle(_qDelta);
    if (now >= this.grab.rotLockUntil && angle >= 0.74 && mag >= 0.70) {
      if (this.board.rotate(axis, dir)) this._pulse(ctrl, 0.45, 28);
      this.grab.refQuatLocal.copy(_q2);
      this.grab.rotLockUntil = now + 200;
    }
  }

  _tickGamepads(dt) {
    this.moveCD = Math.max(0, this.moveCD - dt);
    this.rotCD = Math.max(0, this.rotCD - dt);
    const basis = this.cameraBasisOnBoard();

    for (const src of this.session.inputSources) {
      const gp = src.gamepad;
      if (!gp || src.hand) continue;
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
          if (this.board.mode === 'place') this._triggerXRButton('undo', this.ctrl0);
          else this._rotateCameraRoll(basis, 1);
        }
        if (gp.buttons[5] && gp.buttons[5].pressed && !prev[5]) {
          this._triggerXRButton('move', this.ctrl0);
        }
      } else {
        if (this.rotCD <= 0 && (Math.abs(ax) > 0.6 || Math.abs(ay) > 0.6)) {
          if (Math.abs(ax) >= Math.abs(ay)) {
            this._rotateActiveOrNext('y', ax > 0 ? -1 : 1);
            this._pulseRight(0.35, 22);
          } else {
            this._rotateCameraPitch(basis, ay < 0 ? -1 : 1);
          }
          this.rotCD = 0.24;
        }
        if (gp.buttons[4] && gp.buttons[4].pressed && !prev[4]) {
          if (this.board.gameOver) this.board.reset();
          else if (this.board.mode === 'place') this._rotateActiveOrNext('y', 1);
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
    this._rotateActiveOrNext(axis, sign);
    this._pulseRight(0.35, 22);
  }

  _rotateCameraRoll(basis, dir) {
    const axis = basis.fx !== 0 ? 'x' : 'z';
    const sign = (basis.fx !== 0 ? basis.fx : basis.fz) * dir;
    this._rotateActiveOrNext(axis, sign);
    this._pulseRight(0.35, 22);
  }
}

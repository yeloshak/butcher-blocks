// Quest 3 & Apple Vision Pro WebXR controller (v0.5):
// - Auto-negotiates reference space ('local-floor' on Quest 3, 'local' on Vision Pro)
// - Auto-positions board in front of actual head gaze on Vision Pro (never buried on the floor!)
// - True joint-based hand tracking (thumb-tip + index-finger-tip pinch w/ hysteresis + wrist joint)
// - Symmetric angle-axis 90-deg wrist ratchet (zero Euler bias) + persistent orientation on release
// - Off-hand pinch spins Yaw +90 deg while holding; 2-row 3D poke deck (UNDO, MODE, MOVE, RESET + YAW/PITCH/ROLL)
// - Full Quest 3 Touch controller support (Grip grab, dual thumbsticks, haptics) in parallel
import * as THREE from 'three';
import { CELL, BASE_H } from './scene.js';
import { GRID_X, GRID_Y, GRID_Z } from './board.js';
import { rotateCells } from './pieces.js';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qInv = new THREE.Quaternion();
const _qDelta = new THREE.Quaternion();
const _invBoardQ = new THREE.Quaternion();
const _raycaster = new THREE.Raycaster();

// Pure symmetric angle-axis extraction from a unit delta quaternion (zero Euler order bias!)
function extractDominantAxisAngle(q) {
  let x = q.x, y = q.y, z = q.z, w = q.w;
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  w = Math.max(-1, Math.min(1, w));
  const angle = 2 * Math.acos(w);
  const s = Math.sqrt(Math.max(1e-8, 1 - w * w));
  const ax = x / s, ay = y / s, az = z / s;
  const absX = Math.abs(ax), absY = Math.abs(ay), absZ = Math.abs(az);

  // Require clear axis dominance (>= 0.68 of unit vector, i.e., within ~47 deg of axis) so diagonal wobbles don't misfire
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

    this.moveCD = 0;
    this.rotCD = 0;
    this.prevBtns = { left: [], right: [] };
    this.lastBtnTap = 0;

    // Joint-based bare-hand tracking state
    this.handPinch = { left: false, right: false };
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

    // Place Mode carry state (symmetric angle-axis 90-deg ratchet + persistent cells!)
    this.placeGrab = {
      active: false,
      source: null, // 'hand-left' | 'hand-right' | THREE.Group (controller)
      refQuatLocal: new THREE.Quaternion(),
      workingCells: null,
      color: 0xffffff,
      rotLockUntil: 0,
      lastKey: '',
      preview: null,
    };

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
      // When real WebXR Hand Tracking joints are active, _tickBareHands handles pinch with exact fingertip positions
      if (ctrl.userData.isHand && this.hasJointPose) return;

      if (this.placing) {
        this._confirmPlacement();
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
        this._placeInFrontOfHead();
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

    // Auto-negotiate reference space (Quest 3 loves 'local-floor'; Vision Pro loves 'local')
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

    // Transparent passthrough for Quest 3 AR; sleek twilight blue studio for Vision Pro VR (never pitch black!)
    this.renderer.setClearColor(this.isAR ? 0x000000 : 0x142033, this.isAR ? 0 : 1);
    this.bs.setXRMode(true, this.isAR);

    session.addEventListener('end', () => {
      this.session = null;
      this.placing = false;
      this.needsVRPlace = false;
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
      this.bs.setXRMode(false, false);
      this.renderer.setClearColor(0x0f172a, 1);
      this.board.paused = false;
      this.bs.syncBoard(this.board);
      this.onStatus('desktop');
    });

    if (this.isAR) {
      this.startPlacement();
    } else {
      // Vision Pro / VR mode: place directly in front of actual head pose on the first XR frame!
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

  _placeInFrontOfHead() {
    const xrCam = this.renderer.xr.getCamera();
    xrCam.getWorldPosition(_v1);
    xrCam.getWorldDirection(_v2);
    _v2.y = 0;
    if (_v2.lengthSq() < 1e-4) _v2.set(0, 0, -1);
    _v2.normalize();
    // 62 cm in front of head, 34 cm below eye level — comfortable arm's reach for hand tracking!
    this.bs.boardRoot.position.set(
      _v1.x + _v2.x * 0.62,
      _v1.y - 0.34,
      _v1.z + _v2.z * 0.62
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

    // On Vision Pro / VR, wait for first real viewerPose so board lands cleanly right in front of your face
    if (this.needsVRPlace && frame) {
      const rs = this.renderer.xr.getReferenceSpace();
      if (rs && frame.getViewerPose(rs)) {
        this.needsVRPlace = false;
        this._placeInFrontOfHead();
        this.sfx.placeBoard();
      }
    }

    // 1. Bare-hand joint tracking (Quest 3 & Vision Pro)
    const hands = this._tickBareHands(frame);

    // 2. Hit-test reticle update while placing on kitchen island / coffee table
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
          _v1.x + _v2.x * 0.68,
          _v1.y - 0.38,
          _v1.z + _v2.z * 0.68
        );
      }
      return;
    }

    // 3. Place Mode carry (bare hand OR controller)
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

      const wasPinched = this.handPinch[side];
      const nowPinched = wasPinched ? dist < 0.040 : dist < 0.024;
      this.handPinch[side] = nowPinched;

      const pinchPos = new THREE.Vector3((tp.x + ip.x) * 0.5, (tp.y + ip.y) * 0.5, (tp.z + ip.z) * 0.5);
      const indexPos = new THREE.Vector3(ip.x, ip.y, ip.z);
      const wristQuat = pw
        ? new THREE.Quaternion(pw.transform.orientation.x, pw.transform.orientation.y, pw.transform.orientation.z, pw.transform.orientation.w)
        : new THREE.Quaternion(pi.transform.orientation.x, pi.transform.orientation.y, pi.transform.orientation.z, pi.transform.orientation.w);

      out[side] = { pinchPos, indexPos, wristQuat, pinched: nowPinched };

      const dot = this.bs.handDots[side];
      dot.visible = true;
      dot.position.copy(nowPinched ? pinchPos : indexPos);
      dot.material.color.setHex(nowPinched ? 0xfbbf24 : 0x38bdf8);
      dot.scale.setScalar(nowPinched ? 1.35 : 1.0);

      // Fingertip poke on the 2-row 3D button deck (works whenever not actively holding a block with THIS hand)
      const thisHandHolding = this.placeGrab.active && this.placeGrab.source === ('hand-' + side);
      if (!this.placing && !thisHandHolding) {
        let touchingAny = false;
        for (const btn of this.bs.xrButtons) {
          btn.mesh.getWorldPosition(_v1);
          const bd = indexPos.distanceTo(_v1);
          if (bd < 0.060) hotBtnId = btn.id;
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
        } else if (this.board.mode === 'place') {
          if (!this.placeGrab.active) {
            this._beginPlaceGrab(srcKey, wristQuat);
          } else if (this.placeGrab.source !== srcKey) {
            // Off-hand pinch while holding a piece = instant clean Yaw +90 deg spin!
            this._rotateActiveOrNext('y', 1);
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
    this.placeGrab.workingCells = this.board.nextPiece.cells.map(c => [...c]);
    this.placeGrab.color = this.board.nextPiece.color;
    this.placeGrab.rotLockUntil = performance.now() + 140;
    this.placeGrab.lastKey = '';
    this.placeGrab.preview = null;

    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    this.placeGrab.refQuatLocal.copy(_invBoardQ).multiply(worldQuat);

    this.bs.setHeldPiece({ cells: this.placeGrab.workingCells, color: this.placeGrab.color });
    this.bs.syncBoard(this.board);
    this.sfx.move();
    if (source && source.isObject3D) this._pulse(source, 0.35, 24);
  }

  _tickPlaceGrabPose(worldPos, worldQuat, ctrlForHaptics) {
    _v1.copy(worldPos);
    this.bs.boardRoot.worldToLocal(_v1);
    this.bs.heldGroup.position.copy(_v1);

    // Symmetric angle-axis 90-degree wrist ratchet (every ~42 deg twist snaps cleanly & resets reference!)
    this.bs.boardRoot.getWorldQuaternion(_invBoardQ).invert();
    _q2.copy(_invBoardQ).multiply(worldQuat);
    _qInv.copy(this.placeGrab.refQuatLocal).invert();
    _qDelta.copy(_q2).multiply(_qInv);

    const now = performance.now();
    const { angle, axis, dir, mag } = extractDominantAxisAngle(_qDelta);
    if (now >= this.placeGrab.rotLockUntil && angle >= 0.72 && mag >= 0.68) {
      this.placeGrab.workingCells = rotateCells(this.placeGrab.workingCells, axis, dir);
      this.bs.updateHeldCells(this.placeGrab.workingCells, this.placeGrab.color);
      this.placeGrab.refQuatLocal.copy(_q2);
      this.placeGrab.rotLockUntil = now + 180;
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

    const preview = { cells: snappedCells, x: gx, y: gy, z: gz, valid, restY };
    this.placeGrab.preview = preview;
    this.bs.setHandPreview(preview);
  }

  _cancelPlaceGrab() {
    this.placeGrab.active = false;
    this.placeGrab.source = null;
    this.placeGrab.workingCells = null;
    this.placeGrab.preview = null;
    this.bs.setHeldPiece(null);
    this.bs.setHandPreview(null);
  }

  _endPlaceGrab(ctrl) {
    const p = this.placeGrab.preview;
    const savedCells = this.placeGrab.workingCells;
    this._cancelPlaceGrab();

    if (p && p.valid) {
      this.board.placeAt(p.cells, p.x, p.y, p.z);
      if (ctrl) this._pulse(ctrl, 0.75, 55);
    } else {
      // Released outside well -> PERSIST rotated orientation on the pedestal so you can ratchet 180/270 deg cleanly!
      if (savedCells && this.board.nextPiece) {
        this.board.nextPiece.cells = savedCells.map(c => [...c]);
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
    if (now >= this.grab.rotLockUntil && angle >= 0.72 && mag >= 0.68) {
      if (this.board.rotate(axis, dir)) this._pulse(ctrl, 0.45, 28);
      this.grab.refQuatLocal.copy(_q2);
      this.grab.rotLockUntil = now + 180;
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
        // Left stick click (3): toggle mode
        if (gp.buttons[3] && gp.buttons[3].pressed && !prev[3]) {
          this._triggerXRButton('mode', this.ctrl0);
        }
        // Left X (4): UNDO in Place Mode, Roll in Drop Mode
        if (gp.buttons[4] && gp.buttons[4].pressed && !prev[4]) {
          if (this.board.mode === 'place') this._triggerXRButton('undo', this.ctrl0);
          else this._rotateCameraRoll(basis, 1);
        }
        // Left Y (5): Reposition / Move table
        if (gp.buttons[5] && gp.buttons[5].pressed && !prev[5]) {
          this._triggerXRButton('move', this.ctrl0);
        }
      } else {
        // Right stick rotates both in Drop Mode AND while holding/prepping a piece in Place Mode!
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

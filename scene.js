// Three.js tabletop sculpture: end-grain butcher block, translucent acrylic cubes,
// laser drop-shadow projection, shattering plane-clear physics, and diegetic 3D HUD.
import * as THREE from 'three';
import { GRID_X, GRID_Y, GRID_Z } from './board.js';
import { LAYER_COLORS } from './pieces.js';

export const CELL = 0.056; // 5.6 cm voxels -> 28 cm (11") wide x 67 cm (26.5") tall well
export const BASE_H = 0.036; // 3.6 cm thick end-grain butcher block

function makeButcherBlockTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  const woods = ['#8d5b34', '#a46c3f', '#7a4b29', '#b57f4e', '#945f35', '#6e4223'];
  const tiles = 8;
  const s = c.width / tiles;

  for (let gy = 0; gy < tiles; gy++) {
    for (let gx = 0; gx < tiles; gx++) {
      const idx = (gx * 7 + gy * 13 + (gx ^ gy)) % woods.length;
      ctx.fillStyle = woods[idx];
      ctx.fillRect(gx * s, gy * s, s, s);

      // Subtle end-grain ring / fiber strokes
      ctx.strokeStyle = 'rgba(30, 14, 4, 0.14)';
      ctx.lineWidth = 1.5;
      for (let k = 0; k < 6; k++) {
        ctx.beginPath();
        const r = (k + 1) * (s * 0.14);
        ctx.arc(gx * s + s * ((gx % 2) ? 0.2 : 0.8), gy * s + s * ((gy % 2) ? 0.2 : 0.8), r, 0, Math.PI * 2);
        ctx.stroke();
      }
      // Crisp glue seam
      ctx.strokeStyle = 'rgba(25, 12, 4, 0.35)';
      ctx.lineWidth = 2;
      ctx.strokeRect(gx * s, gy * s, s, s);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export class ButcherScene {
  constructor(renderer) {
    this.renderer = renderer;
    this.scene = new THREE.Scene();

    // Lighting tuned to look crisp over both real-world MR passthrough and desktop studio
    this.scene.add(new THREE.HemisphereLight(0xfff8ee, 0x3b4d6b, 1.15));
    const key = new THREE.DirectionalLight(0xfff4e0, 2.2);
    key.position.set(1.4, 2.8, 1.6);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 0.2;
    key.shadow.camera.far = 8;
    const d = 1.1;
    key.shadow.camera.left = -d;
    key.shadow.camera.right = d;
    key.shadow.camera.top = d;
    key.shadow.camera.bottom = -d;
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0x7dd3fc, 0.9);
    rim.position.set(-1.5, 1.8, -1.2);
    this.scene.add(rim);

    // Desktop-only studio table (hidden automatically in XR passthrough!)
    this.studioGroup = this._buildDesktopStudio();
    this.scene.add(this.studioGroup);

    // Master anchor group — moves onto the kitchen island / coffee table in MR
    this.boardRoot = new THREE.Group();
    this.boardRoot.position.set(0, 0, 0);
    this.scene.add(this.boardRoot);

    this._buildButcherBase();
    this._buildWellFrame();
    this._buildHudPedestal();

    // Dynamic groups inside boardRoot
    this.settledGroup = new THREE.Group();
    this.activeGroup = new THREE.Group();
    this.ghostGroup = new THREE.Group();
    this.nextGroup = new THREE.Group();
    this.heldGroup = new THREE.Group();
    this.fxGroup = new THREE.Group();
    this.boardRoot.add(this.settledGroup, this.activeGroup, this.ghostGroup, this.heldGroup, this.fxGroup);
    this.nextAnchor.add(this.nextGroup);

    this.heldGroup.visible = false;
    this.handPreview = null; // { cells, x, y, z, color, valid, restY } set by XR Place Mode

    // Shared geometries & cached materials
    this.cubeGeo = new THREE.BoxGeometry(CELL * 0.91, CELL * 0.91, CELL * 0.91);
    this.edgeGeo = new THREE.EdgesGeometry(this.cubeGeo);
    this.miniGeo = new THREE.BoxGeometry(CELL * 0.48, CELL * 0.48, CELL * 0.48);
    this.layerMats = LAYER_COLORS.map(hex => this._makeBlockMat(hex, 0.88, 0.14));
    this.activeMatCache = new Map();
    this.ghostMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    });
    this.ghostEdgeMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.85,
    });
    this.ghostBadMat = new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    this.ghostBadEdgeMat = new THREE.LineBasicMaterial({
      color: 0xf87171,
      transparent: true,
      opacity: 0.95,
    });
    this.beamMat = new THREE.LineBasicMaterial({
      color: 0x7dd3fc,
      transparent: true,
      opacity: 0.28,
    });
    this.edgeMat = new THREE.LineBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.35,
    });

    this.particles = [];
    this.pulseT = 0;

    // Surface placement reticle (visible during MR placement phase)
    this.reticle = this._buildReticle();
    this.reticle.visible = false;
    this.scene.add(this.reticle);
  }

  _makeBlockMat(hex, opacity = 0.9, emissiveIntensity = 0.15) {
    return new THREE.MeshPhysicalMaterial({
      color: hex,
      emissive: hex,
      emissiveIntensity,
      roughness: 0.16,
      metalness: 0.05,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
      transparent: true,
      opacity,
    });
  }

  _activeMat(hex) {
    if (!this.activeMatCache.has(hex)) {
      this.activeMatCache.set(hex, this._makeBlockMat(hex, 0.95, 0.32));
    }
    return this.activeMatCache.get(hex);
  }

  _buildDesktopStudio() {
    const g = new THREE.Group();
    // Subtle sunlit studio floor/countertop for flatscreen preview
    const plane = new THREE.Mesh(
      new THREE.CylinderGeometry(1.4, 1.4, 0.04, 48),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.75, metalness: 0.1 })
    );
    plane.position.y = -0.021;
    plane.receiveShadow = true;
    g.add(plane);
    return g;
  }

  _buildButcherBase() {
    const w = GRID_X * CELL + 0.075;
    const d = GRID_Z * CELL + 0.075;
    const woodTex = makeButcherBlockTexture();
    const woodMat = new THREE.MeshStandardMaterial({
      map: woodTex,
      roughness: 0.42,
      metalness: 0.05,
    });

    const slab = new THREE.Mesh(new THREE.BoxGeometry(w, BASE_H, d), woodMat);
    slab.position.y = BASE_H / 2;
    slab.castShadow = true;
    slab.receiveShadow = true;
    this.boardRoot.add(slab);

    // Brushed brass corner brackets
    const brassMat = new THREE.MeshStandardMaterial({
      color: 0xd4af37,
      roughness: 0.28,
      metalness: 0.88,
    });
    const hw = w / 2;
    const hd = d / 2;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const cap = new THREE.Mesh(new THREE.BoxGeometry(0.024, BASE_H + 0.004, 0.024), brassMat);
        cap.position.set(sx * (hw - 0.006), BASE_H / 2, sz * (hd - 0.006));
        this.boardRoot.add(cap);
      }
    }

    // Glowing recessed 5x5 grid lines inlaid on top of the butcher block
    const gridW = GRID_X * CELL;
    const gridD = GRID_Z * CELL;
    const pts = [];
    for (let i = 0; i <= GRID_X; i++) {
      const x = -gridW / 2 + i * CELL;
      pts.push(x, BASE_H + 0.0015, -gridD / 2, x, BASE_H + 0.0015, gridD / 2);
    }
    for (let j = 0; j <= GRID_Z; j++) {
      const z = -gridD / 2 + j * CELL;
      pts.push(-gridW / 2, BASE_H + 0.0015, z, gridW / 2, BASE_H + 0.0015, z);
    }
    const gGeo = new THREE.BufferGeometry();
    gGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const gLines = new THREE.LineSegments(
      gGeo,
      new THREE.LineBasicMaterial({ color: 0xfde68a, transparent: true, opacity: 0.72 })
    );
    this.boardRoot.add(gLines);
  }

  _buildWellFrame() {
    const gw = GRID_X * CELL;
    const gd = GRID_Z * CELL;
    const gh = GRID_Y * CELL;
    const hw = gw / 2;
    const hd = gd / 2;

    const pts = [];
    // 4 vertical corner rails
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        pts.push(sx * hw, BASE_H, sz * hd, sx * hw, BASE_H + gh, sz * hd);
      }
    }
    // Subtle elevation rings every 3 layers + top rim
    for (const y of [3, 6, 9, GRID_Y]) {
      const py = BASE_H + y * CELL;
      pts.push(
        -hw, py, -hd,  hw, py, -hd,
         hw, py, -hd,  hw, py,  hd,
         hw, py,  hd, -hw, py,  hd,
        -hw, py,  hd, -hw, py, -hd
      );
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const frame = new THREE.LineSegments(
      geo,
      new THREE.LineBasicMaterial({ color: 0x93c5fd, transparent: true, opacity: 0.36 })
    );
    this.boardRoot.add(frame);
  }

  _buildHudPedestal() {
    // Sleek floating scoreboard & Next-Piece pedestal tucked right beside the block
    const sideX = (GRID_X * CELL) / 2 + 0.145;

    // Scoreboard canvas texture
    this.hudCanvas = document.createElement('canvas');
    this.hudCanvas.width = 512;
    this.hudCanvas.height = 320;
    this.hudCtx = this.hudCanvas.getContext('2d');
    this.hudTex = new THREE.CanvasTexture(this.hudCanvas);
    this.hudTex.colorSpace = THREE.SRGBColorSpace;

    const hudMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.18, 0.112),
      new THREE.MeshBasicMaterial({ map: this.hudTex, transparent: true, side: THREE.DoubleSide })
    );
    hudMesh.position.set(sideX, BASE_H + 0.11, 0.04);
    hudMesh.rotation.y = -0.32;
    this.boardRoot.add(hudMesh);
    this.hudMesh = hudMesh;

    // Next-piece floating holographic pedestal
    this.nextAnchor = new THREE.Group();
    this.nextAnchor.position.set(sideX, BASE_H + 0.27, 0.04);
    this.boardRoot.add(this.nextAnchor);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.046, 0.054, 32),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.55, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = -0.045;
    this.nextAnchor.add(ring);

    // 3 tactile 3D buttons below the scoreboard — poke directly with index fingertip or controller ray!
    this.xrButtons = [];
    const btnSpecs = [
      { id: 'mode',    label: 'MODE: DROP',  color: '#38bdf8', y: BASE_H + 0.036, xOff: -0.062 },
      { id: 'move',    label: 'MOVE',        color: '#fbbf24', y: BASE_H + 0.036, xOff:  0.012 },
      { id: 'restart', label: 'RESET',       color: '#f87171', y: BASE_H + 0.036, xOff:  0.074 },
    ];
    const btnGroup = new THREE.Group();
    btnGroup.position.set(sideX, 0, 0.04);
    btnGroup.rotation.y = -0.32;
    this.boardRoot.add(btnGroup);
    for (const sp of btnSpecs) {
      const c = document.createElement('canvas');
      c.width = 256; c.height = 96;
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      const bw = sp.id === 'mode' ? 0.088 : 0.052;
      const bh = 0.032;
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(bw, bh, 0.012),
        [
          new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 }),
          new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 }),
          new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 }),
          new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 }),
          new THREE.MeshBasicMaterial({ map: tex }),
          new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 }),
        ]
      );
      mesh.position.set(sp.xOff, sp.y, 0.006);
      btnGroup.add(mesh);
      const entry = { id: sp.id, label: sp.label, color: sp.color, mesh, canvas: c, ctx: c.getContext('2d'), tex, w: bw, h: bh, hot: false };
      this._drawXRButton(entry);
      this.xrButtons.push(entry);
    }

    // Glowing fingertip cursor beads (visible in hands-only mode so pinch & poke feel crisp)
    this.handDots = {
      left: this._makeHandDot(),
      right: this._makeHandDot(),
    };
    this.scene.add(this.handDots.left, this.handDots.right);
  }

  _makeHandDot() {
    const m = new THREE.Mesh(
      new THREE.SphereGeometry(0.01, 14, 14),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.9 })
    );
    m.visible = false;
    return m;
  }

  _drawXRButton(btn) {
    const ctx = btn.ctx;
    ctx.clearRect(0, 0, 256, 96);
    ctx.fillStyle = btn.hot ? 'rgba(56, 189, 248, 0.45)' : 'rgba(15, 23, 42, 0.92)';
    ctx.beginPath();
    ctx.roundRect(4, 4, 248, 88, 18);
    ctx.fill();
    ctx.strokeStyle = btn.hot ? '#ffffff' : btn.color;
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 32px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(btn.label, 128, 50);
    btn.tex.needsUpdate = true;
  }

  updateXRModeButton(mode) {
    const btn = this.xrButtons.find(b => b.id === 'mode');
    if (!btn) return;
    btn.label = mode === 'place' ? 'PLACE' : 'DROP';
    btn.color = mode === 'place' ? '#4ade80' : '#38bdf8';
    this._drawXRButton(btn);
  }

  setXRButtonHot(id) {
    for (const b of this.xrButtons) {
      const want = b.id === id;
      if (b.hot !== want) {
        b.hot = want;
        this._drawXRButton(b);
      }
    }
  }

  _buildReticle() {
    const g = new THREE.Group();
    const outer = new THREE.Mesh(
      new THREE.RingGeometry(0.16, 0.19, 40),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24, side: THREE.DoubleSide, transparent: true, opacity: 0.9 })
    );
    outer.rotation.x = -Math.PI / 2;
    const inner = new THREE.Mesh(
      new THREE.RingGeometry(0.03, 0.045, 24),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide, transparent: true, opacity: 0.95 })
    );
    inner.rotation.x = -Math.PI / 2;
    g.add(outer, inner);
    return g;
  }

  cellToLocal(x, y, z) {
    return new THREE.Vector3(
      (x - (GRID_X - 1) / 2) * CELL,
      BASE_H + (y + 0.5) * CELL,
      (z - (GRID_Z - 1) / 2) * CELL
    );
  }

  _makeCube(mat, highlight = false) {
    const m = new THREE.Mesh(this.cubeGeo, mat);
    m.castShadow = true;
    m.receiveShadow = true;
    const edges = new THREE.LineSegments(
      this.edgeGeo,
      highlight ? this.ghostEdgeMat : this.edgeMat
    );
    m.add(edges);
    return m;
  }

  syncBoard(board) {
    // 1. Rebuild settled stack (colored by height layer for instant 3D depth clarity)
    this.settledGroup.clear();
    for (let y = 0; y < GRID_Y; y++) {
      const mat = this.layerMats[y % this.layerMats.length];
      for (let z = 0; z < GRID_Z; z++) {
        for (let x = 0; x < GRID_X; x++) {
          if (!board.grid[y][z][x]) continue;
          const cube = this._makeCube(mat, false);
          cube.position.copy(this.cellToLocal(x, y, z));
          this.settledGroup.add(cube);
        }
      }
    }

    // 2. Rebuild active piece + laser drop-shadow ghost
    this.activeGroup.clear();
    this.ghostGroup.clear();
    const isPlaceMode = board.mode === 'place';
    const hideWellActive = isPlaceMode && !this.studioGroup.visible; // In XR Place Mode, piece lives on pedestal/hand
    if (!hideWellActive && board.active && !board.gameOver) {
      const a = board.active;
      const mat = this._activeMat(a.color);
      const gy = board.ghostY();

      const beamPts = [];
      for (const [cx, cy, cz] of a.cells) {
        const px = a.x + cx;
        const py = a.y + cy;
        const pz = a.z + cz;
        const pos = this.cellToLocal(px, py, pz);

        const cube = this._makeCube(mat, true);
        cube.position.copy(pos);
        this.activeGroup.add(cube);

        // Ghost cube at landing elevation
        const gPos = this.cellToLocal(px, gy + cy, pz);
        if (gy < a.y) {
          const gCube = new THREE.Mesh(this.cubeGeo, this.ghostMat);
          gCube.position.copy(gPos);
          gCube.add(new THREE.LineSegments(this.edgeGeo, this.ghostEdgeMat));
          this.ghostGroup.add(gCube);

          // Thin vertical drop beam
          beamPts.push(pos.x, pos.y - CELL * 0.45, pos.z, gPos.x, gPos.y + CELL * 0.45, gPos.z);
        }
      }
      if (beamPts.length) {
        const bGeo = new THREE.BufferGeometry();
        bGeo.setAttribute('position', new THREE.Float32BufferAttribute(beamPts, 3));
        this.ghostGroup.add(new THREE.LineSegments(bGeo, this.beamMat));
      }
    } else if (isPlaceMode && this.handPreview) {
      this._renderHandPreview(this.handPreview);
    }

    // 3. Rebuild Next Piece 3D preview (full-scale & grabbable in Place Mode!)
    this.nextGroup.clear();
    if (board.nextPiece && !this.heldGroup.visible) {
      const np = board.nextPiece;
      const mat = this._activeMat(np.color);
      const s = isPlaceMode ? 0.82 : 0.52;
      let cx = 0, cy = 0, cz = 0;
      for (const [x, y, z] of np.cells) { cx += x; cy += y; cz += z; }
      cx /= np.cells.length; cy /= np.cells.length; cz /= np.cells.length;
      for (const [x, y, z] of np.cells) {
        const m = this._makeCube(mat, true);
        m.scale.setScalar(s);
        m.position.set((x - cx) * CELL * s, (y - cy) * CELL * s, (z - cz) * CELL * s);
        this.nextGroup.add(m);
      }
    }

    // 4. Redraw diegetic 3D scoreboard + mode button
    this._drawHud(board);
    this.updateXRModeButton(board.mode);
  }

  // Build full-scale 3D piece mesh attached to the player's hand while carrying in Place Mode
  setHeldPiece(piece) {
    this.heldGroup.clear();
    if (!piece) {
      this.heldGroup.visible = false;
      this.handPreview = null;
      return;
    }
    const mat = this._activeMat(piece.color);
    for (const [x, y, z] of piece.cells) {
      const m = this._makeCube(mat, true);
      m.position.set(x * CELL, y * CELL, z * CELL);
      this.heldGroup.add(m);
    }
    this.heldGroup.visible = true;
  }

  setHandPreview(preview) {
    this.handPreview = preview;
    this.ghostGroup.clear();
    if (preview) this._renderHandPreview(preview);
  }

  _renderHandPreview(p) {
    const mat = p.valid ? this.ghostMat : this.ghostBadMat;
    const edgeMat = p.valid ? this.ghostEdgeMat : this.ghostBadEdgeMat;
    const beamPts = [];
    for (const [cx, cy, cz] of p.cells) {
      const px = p.x + cx;
      const py = p.y + cy;
      const pz = p.z + cz;
      const gPos = this.cellToLocal(px, (p.valid ? p.restY : py) + cy, pz);
      const gCube = new THREE.Mesh(this.cubeGeo, mat);
      gCube.position.copy(gPos);
      gCube.add(new THREE.LineSegments(this.edgeGeo, edgeMat));
      this.ghostGroup.add(gCube);

      if (p.valid && p.restY < p.y) {
        const topPos = this.cellToLocal(px, py, pz);
        beamPts.push(topPos.x, topPos.y - CELL * 0.45, topPos.z, gPos.x, gPos.y + CELL * 0.45, gPos.z);
      }
    }
    if (beamPts.length) {
      const bGeo = new THREE.BufferGeometry();
      bGeo.setAttribute('position', new THREE.Float32BufferAttribute(beamPts, 3));
      this.ghostGroup.add(new THREE.LineSegments(bGeo, this.beamMat));
    }
  }

  _drawHud(board) {
    const ctx = this.hudCtx;
    const W = this.hudCanvas.width;
    const H = this.hudCanvas.height;
    ctx.clearRect(0, 0, W, H);

    // Dark frosted card with brass border
    ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
    ctx.beginPath();
    ctx.roundRect(8, 8, W - 16, H - 16, 28);
    ctx.fill();
    ctx.strokeStyle = '#d4af37';
    ctx.lineWidth = 6;
    ctx.stroke();

    ctx.fillStyle = '#fbbf24';
    ctx.font = '800 32px system-ui, sans-serif';
    ctx.fillText('BUTCHER BLOCKS', 34, 62);
    ctx.fillStyle = board.mode === 'place' ? '#4ade80' : '#38bdf8';
    ctx.font = '700 20px system-ui, sans-serif';
    ctx.fillText(board.mode === 'place' ? 'PLACE MODE' : 'DROP MODE', 352, 60);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 22px system-ui, sans-serif';
    ctx.fillText('SCORE', 34, 118);
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 56px system-ui, sans-serif';
    ctx.fillText(String(board.score), 34, 174);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 22px system-ui, sans-serif';
    ctx.fillText('LAYERS', 34, 232);
    ctx.fillText('LEVEL', 260, 232);

    ctx.fillStyle = '#38bdf8';
    ctx.font = '800 44px system-ui, sans-serif';
    ctx.fillText(String(board.layersCleared), 34, 282);
    ctx.fillStyle = '#4ade80';
    ctx.fillText(String(board.level), 260, 282);

    if (board.gameOver) {
      ctx.fillStyle = 'rgba(239, 68, 68, 0.92)';
      ctx.fillRect(24, 118, W - 48, 76);
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 40px system-ui, sans-serif';
      ctx.fillText('STACK FULL — TRIGGER TO RETRY', 34, 168);
    }

    this.hudTex.needsUpdate = true;
  }

  spawnClearBurst(layers) {
    for (const y of layers) {
      const hex = LAYER_COLORS[y % LAYER_COLORS.length];
      const mat = new THREE.MeshStandardMaterial({
        color: hex,
        emissive: hex,
        emissiveIntensity: 0.6,
        roughness: 0.2,
      });
      for (let z = 0; z < GRID_Z; z++) {
        for (let x = 0; x < GRID_X; x++) {
          const p = new THREE.Mesh(this.miniGeo, mat);
          const pos = this.cellToLocal(x, y, z);
          p.position.copy(pos);
          const ang = Math.atan2(pos.z, pos.x) + (Math.random() - 0.5) * 0.7;
          const spd = 0.35 + Math.random() * 0.55;
          this.fxGroup.add(p);
          this.particles.push({
            mesh: p,
            vx: Math.cos(ang) * spd,
            vy: 0.35 + Math.random() * 0.5,
            vz: Math.sin(ang) * spd,
            rx: (Math.random() - 0.5) * 9,
            ry: (Math.random() - 0.5) * 9,
            life: 1.4,
            maxLife: 1.4,
          });
        }
      }
    }
  }

  setXRMode(inXR) {
    this.studioGroup.visible = !inXR;
  }

  tick(dt) {
    this.pulseT += dt;
    this.nextGroup.rotation.y += dt * 1.1;

    // Gentle pulse on reticle while placing
    if (this.reticle.visible) {
      const s = 1 + Math.sin(this.pulseT * 5) * 0.06;
      this.reticle.scale.set(s, 1, s);
    }

    // Update shattering layer-clear cubes (bounce off the butcher block countertop!)
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i];
      pt.life -= dt;
      if (pt.life <= 0) {
        this.fxGroup.remove(pt.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      pt.vy -= 2.4 * dt;
      pt.mesh.position.x += pt.vx * dt;
      pt.mesh.position.y += pt.vy * dt;
      pt.mesh.position.z += pt.vz * dt;
      pt.mesh.rotation.x += pt.rx * dt;
      pt.mesh.rotation.y += pt.ry * dt;

      // Bounce off countertop height (y = BASE_H)
      if (pt.mesh.position.y < BASE_H + 0.012 && pt.vy < 0) {
        pt.mesh.position.y = BASE_H + 0.012;
        pt.vy = -pt.vy * 0.45;
        pt.vx *= 0.8;
        pt.vz *= 0.8;
      }
      const sc = Math.max(0.01, pt.life / pt.maxLife);
      pt.mesh.scale.setScalar(sc);
    }
  }
}

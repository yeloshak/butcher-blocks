// 5x5x12 3D Tetris board engine with lock delay, wall kicks, and full-plane clears
import { PieceBag, rotateCells, WALL_KICKS } from './pieces.js';

export const GRID_X = 5;
export const GRID_Z = 5;
export const GRID_Y = 12;

export class TetrisBoard {
  constructor(callbacks = {}) {
    this.cb = callbacks; // onMove, onRotate, onLock, onHardDrop, onClear(layersInfo), onGameOver, onChange
    this.mode = 'drop'; // 'drop' (Classic) | 'place' (Grab from pedestal & place in well)
    this.bag = new PieceBag();
    this.reset();
  }

  setMode(mode) {
    this.mode = mode === 'place' ? 'place' : 'drop';
    this.fallTimer = 0;
    this.lockTimer = 0;
    this.softDrop = false;
    this._emit('onChange', this);
  }

  reset() {
    // grid[y][z][x] = 0 (empty) or color int (filled)
    this.grid = Array.from({ length: GRID_Y }, () =>
      Array.from({ length: GRID_Z }, () => new Array(GRID_X).fill(0))
    );
    this.score = 0;
    this.layersCleared = 0;
    this.level = 1;
    this.gameOver = false;
    this.paused = false;
    this.fallTimer = 0;
    this.lockTimer = 0;
    this.softDrop = false;
    this.undoStack = [];
    this.bag = new PieceBag();
    this.nextPiece = this.bag.next();
    this.active = null;
    this.spawn();
    this._emit('onChange', this);
  }

  _pushUndo(placedPiece = null) {
    const snap = {
      grid: this.grid.map(layer => layer.map(row => row.slice())),
      score: this.score,
      layersCleared: this.layersCleared,
      level: this.level,
      gameOver: this.gameOver,
      active: this.active ? { ...this.active, cells: this.active.cells.map(c => [...c]) } : null,
      nextPiece: placedPiece
        ? { name: placedPiece.name, color: placedPiece.color, cells: placedPiece.cells.map(c => [...c]) }
        : (this.nextPiece ? { ...this.nextPiece, cells: this.nextPiece.cells.map(c => [...c]) } : null),
    };
    this.undoStack.push(snap);
    if (this.undoStack.length > 15) this.undoStack.shift();
  }

  undo() {
    if (!this.undoStack.length) return false;
    const snap = this.undoStack.pop();
    this.grid = snap.grid;
    this.score = snap.score;
    this.layersCleared = snap.layersCleared;
    this.level = snap.level;
    this.gameOver = false;
    this.active = snap.active;
    this.nextPiece = snap.nextPiece;
    this.fallTimer = 0;
    this.lockTimer = 0;
    this._emit('onUndo');
    this._emit('onChange', this);
    return true;
  }

  rotateNext(axis, dir = 1) {
    if (!this.nextPiece || this.gameOver) return false;
    this.nextPiece.cells = rotateCells(this.nextPiece.cells, axis, dir);
    this._emit('onRotate');
    this._emit('onChange', this);
    return true;
  }

  _emit(name, arg) {
    if (this.cb[name]) this.cb[name](arg);
  }

  fallInterval() {
    // Starts relaxed (1.15s) for 3D spatial comfort, speeds up smoothly per level
    const base = Math.max(0.26, 1.15 - (this.level - 1) * 0.085);
    return this.softDrop ? Math.min(base, 0.11) : base;
  }

  spawn() {
    const p = this.nextPiece;
    this.nextPiece = this.bag.next();
    // Place near top center so highest voxel sits at GRID_Y - 1
    let maxY = -99;
    for (const [, y] of p.cells) if (y > maxY) maxY = y;
    const spawnPos = { x: Math.floor(GRID_X / 2), y: GRID_Y - 1 - maxY, z: Math.floor(GRID_Z / 2) };
    this.active = { ...p, x: spawnPos.x, y: spawnPos.y, z: spawnPos.z };
    this.fallTimer = 0;
    this.lockTimer = 0;

    if (!this.canPlace(this.active.cells, this.active.x, this.active.y, this.active.z)) {
      this.gameOver = true;
      this._emit('onGameOver');
    }
  }

  canPlace(cells, px, py, pz) {
    for (const [cx, cy, cz] of cells) {
      const x = px + cx;
      const y = py + cy;
      const z = pz + cz;
      if (x < 0 || x >= GRID_X || z < 0 || z >= GRID_Z || y < 0) return false;
      if (y < GRID_Y && this.grid[y][z][x]) return false;
    }
    return true;
  }

  move(dx, dy, dz) {
    if (this.gameOver || this.paused || !this.active) return false;
    const nx = this.active.x + dx;
    const ny = this.active.y + dy;
    const nz = this.active.z + dz;
    if (!this.canPlace(this.active.cells, nx, ny, nz)) return false;
    this.active.x = nx;
    this.active.y = ny;
    this.active.z = nz;
    if (dx !== 0 || dz !== 0) {
      this.lockTimer = Math.max(0, this.lockTimer - 0.18);
      this._emit('onMove');
    }
    this._emit('onChange', this);
    return true;
  }

  rotate(axis, dir = 1) {
    if (this.gameOver || this.paused || !this.active) return false;
    const rotated = rotateCells(this.active.cells, axis, dir);
    for (const [kx, ky, kz] of WALL_KICKS) {
      if (this.canPlace(rotated, this.active.x + kx, this.active.y + ky, this.active.z + kz)) {
        this.active.cells = rotated;
        this.active.x += kx;
        this.active.y += ky;
        this.active.z += kz;
        this.lockTimer = Math.max(0, this.lockTimer - 0.22);
        this._emit('onRotate');
        this._emit('onChange', this);
        return true;
      }
    }
    return false;
  }

  ghostY() {
    if (!this.active) return 0;
    let y = this.active.y;
    while (this.canPlace(this.active.cells, this.active.x, y - 1, this.active.z)) {
      y--;
    }
    return y;
  }

  hardDrop() {
    if (this.gameOver || this.paused || !this.active) return;
    const targetY = this.ghostY();
    const dropped = this.active.y - targetY;
    this.active.y = targetY;
    this.score += dropped * 2;
    this._emit('onHardDrop');
    this._lockActive();
  }

  _lockActive(skipUndo = false) {
    if (!skipUndo) this._pushUndo();
    const a = this.active;
    let toppedOut = false;
    for (const [cx, cy, cz] of a.cells) {
      const x = a.x + cx;
      const y = a.y + cy;
      const z = a.z + cz;
      if (y >= GRID_Y) {
        toppedOut = true;
      } else if (y >= 0 && x >= 0 && x < GRID_X && z >= 0 && z < GRID_Z) {
        this.grid[y][z][x] = a.color;
      }
    }
    this._emit('onLock');

    // Check full 5x5 horizontal layers
    const fullLayers = [];
    for (let y = 0; y < GRID_Y; y++) {
      let full = true;
      for (let z = 0; z < GRID_Z && full; z++) {
        for (let x = 0; x < GRID_X; x++) {
          if (!this.grid[y][z][x]) {
            full = false;
            break;
          }
        }
      }
      if (full) fullLayers.push(y);
    }

    if (fullLayers.length > 0) {
      // Remove from top down so indices stay valid
      for (let i = fullLayers.length - 1; i >= 0; i--) {
        this.grid.splice(fullLayers[i], 1);
        this.grid.push(Array.from({ length: GRID_Z }, () => new Array(GRID_X).fill(0)));
      }
      const pts = [0, 250, 650, 1200, 2000][Math.min(4, fullLayers.length)] * this.level;
      this.score += pts;
      this.layersCleared += fullLayers.length;
      this.level = 1 + Math.floor(this.layersCleared / 3);
      this._emit('onClear', { layers: fullLayers, count: fullLayers.length, points: pts });
    }

    if (toppedOut) {
      this.gameOver = true;
      this._emit('onGameOver');
    } else {
      this.spawn();
    }
    this._emit('onChange', this);
  }

  // Used by MR Place Mode: directly commit a hand-placed piece at (x, y, z) with given cells
  placeAt(cells, x, y, z) {
    if (this.gameOver || this.paused) return false;
    if (!this.canPlace(cells, x, y, z)) return false;
    // Save snapshot with the exact piece & orientation being placed so Undo restores it to the pedestal
    this._pushUndo({ name: this.nextPiece.name, color: this.nextPiece.color, cells });
    // Drop straight down from (x, y, z) to resting height so pieces always settle cleanly
    let restY = y;
    while (this.canPlace(cells, x, restY - 1, z)) restY--;
    this.active = {
      name: this.nextPiece.name,
      color: this.nextPiece.color,
      cells: cells.map(c => [...c]),
      x,
      y: restY,
      z,
    };
    this.score += 10;
    this._emit('onHardDrop');
    this._lockActive(true);
    return true;
  }

  tick(dt) {
    if (this.gameOver || this.paused || !this.active) return;
    // In Place Mode, gravity is off — players grab from the pedestal and place at their own pace
    if (this.mode === 'place') return;
    const onSurface = !this.canPlace(this.active.cells, this.active.x, this.active.y - 1, this.active.z);
    if (onSurface) {
      this.lockTimer += dt;
      if (this.lockTimer >= 0.55) {
        this._lockActive();
      }
      return;
    }

    this.lockTimer = 0;
    this.fallTimer += dt;
    const interval = this.fallInterval();
    if (this.fallTimer >= interval) {
      this.fallTimer -= interval;
      if (this.softDrop) this.score += 1;
      this.move(0, -1, 0);
    }
  }
}

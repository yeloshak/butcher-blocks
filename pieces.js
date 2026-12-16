// Curated 3D polycubes for 5x5x12 MR Tetris — exact integer 90-degree rotations

export const LAYER_COLORS = [
  0xff6b35, // y=0  warm tangerine
  0xff9f1c, // y=1  amber gold
  0xf7d002, // y=2  sunbeam
  0x2ec4b6, // y=3  seafoam teal
  0x00bbf9, // y=4  bright cyan
  0x3a86ff, // y=5  cobalt blue
  0x8338ec, // y=6  electric violet
  0xd946ef, // y=7  orchid magenta
  0xff006e, // y=8  berry rose
  0xff4d6d, // y=9  coral red
  0x52b788, // y=10 emerald
  0xaacc00, // y=11 chartreuse
];

// 8 recognizable, fun 3D shapes (3–4 voxels each, centered near origin)
export const PIECE_DEFS = [
  { name: 'I3',     color: 0x00d4ff, cells: [[-1, 0, 0], [0, 0, 0], [1, 0, 0]] },
  { name: 'I4',     color: 0x38bdf8, cells: [[-1, 0, 0], [0, 0, 0], [1, 0, 0], [2, 0, 0]] },
  { name: 'O2x2',   color: 0xfacc15, cells: [[0, 0, 0], [1, 0, 0], [0, 0, 1], [1, 0, 1]] },
  { name: 'L',      color: 0xfb923c, cells: [[-1, 0, 0], [0, 0, 0], [1, 0, 0], [1, 0, 1]] },
  { name: 'T',      color: 0xc084fc, cells: [[-1, 0, 0], [0, 0, 0], [1, 0, 0], [0, 0, 1]] },
  { name: 'S',      color: 0x4ade80, cells: [[-1, 0, 0], [0, 0, 0], [0, 0, 1], [1, 0, 1]] },
  { name: 'Tripod', color: 0xf472b6, cells: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] },
  { name: 'Screw',  color: 0x2dd4bf, cells: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [1, 1, 1]] },
];

// Exact integer 90-degree rotation around axis ('x' | 'y' | 'z'), dir = +1 or -1
export function rotateCells(cells, axis, dir = 1) {
  const s = dir >= 0 ? 1 : -1;
  return cells.map(([x, y, z]) => {
    if (axis === 'x') return [x, -s * z, s * y];
    if (axis === 'y') return [s * z, y, -s * x];
    return [-s * y, s * x, z]; // 'z'
  });
}

// Wall-kick offsets tried in order when a 90-degree rotation collides
export const WALL_KICKS = [
  [0, 0, 0],
  [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
  [0, 1, 0], [0, -1, 0],
  [1, 0, 1], [-1, 0, -1], [1, 0, -1], [-1, 0, 1],
  [2, 0, 0], [-2, 0, 0], [0, 0, 2], [0, 0, -2],
];

export class PieceBag {
  constructor() {
    this.bag = [];
  }
  next() {
    if (!this.bag.length) {
      this.bag = PIECE_DEFS.map((_, i) => i);
      for (let i = this.bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.bag[i], this.bag[j]] = [this.bag[j], this.bag[i]];
      }
    }
    const def = PIECE_DEFS[this.bag.pop()];
    return {
      name: def.name,
      color: def.color,
      cells: def.cells.map(c => [...c]),
    };
  }
}

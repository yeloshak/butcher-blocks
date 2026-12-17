// Synthesized Web Audio sound effects — warm wood tocks, crisp snaps, marimba clears
export class SoundFX {
  constructor() {
    this.ctx = null;
    this.muted = false;
  }

  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  _tone(freq, dur, type = 'sine', vol = 0.18, delay = 0, freqEnd = null) {
    if (this.muted) return;
    this.unlock();
    if (!this.ctx) return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (freqEnd) osc.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(vol, t + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  move() {
    // Subtle wooden block tap
    this._tone(310, 0.045, 'triangle', 0.08, 0, 220);
  }

  rotate() {
    // Crisp mechanical snap click
    this._tone(540, 0.055, 'sine', 0.11, 0, 720);
    this._tone(1080, 0.03, 'triangle', 0.04, 0.005, 880);
  }

  lock() {
    // Warm butcher-block thunk
    this._tone(155, 0.11, 'triangle', 0.18, 0, 82);
    this._tone(240, 0.06, 'sine', 0.09, 0, 140);
  }

  hardDrop() {
    // Punchier wood thud
    this._tone(130, 0.15, 'triangle', 0.25, 0, 58);
    this._tone(320, 0.05, 'sine', 0.1, 0, 120);
  }

  placeBoard() {
    // Anchoring chime on kitchen island
    this._tone(392, 0.14, 'sine', 0.14, 0);
    this._tone(587.33, 0.22, 'sine', 0.16, 0.06);
  }

  undo() {
    // Gentle reverse wood-chime
    this._tone(493.88, 0.11, 'sine', 0.14, 0);
    this._tone(369.99, 0.16, 'triangle', 0.14, 0.06);
  }

  clear(layers = 1) {
    // Ascending marimba / glass chord
    const notes = layers >= 3
      ? [523.25, 659.25, 783.99, 1046.5, 1318.5]
      : layers === 2
        ? [523.25, 659.25, 783.99, 1046.5]
        : [523.25, 659.25, 783.99];
    notes.forEach((f, i) => {
      this._tone(f, 0.34, 'sine', 0.18, i * 0.055);
      this._tone(f * 2, 0.18, 'triangle', 0.05, i * 0.055 + 0.01);
    });
  }

  gameOver() {
    [392, 349.23, 311.13, 261.63].forEach((f, i) => {
      this._tone(f, 0.28, 'triangle', 0.15, i * 0.11, f * 0.96);
    });
  }
}

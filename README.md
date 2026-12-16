# Butcher Blocks

A 3D Mixed-Reality (`5×5×12`) Tetris sculpture built with **Three.js + WebXR (`immersive-ar`)**, designed to sit right on your kitchen island or coffee table on **Meta Quest 3** (and playable on desktop or Vision Pro VR).

## Put it online (GitHub Pages — Required for WebXR HTTPS)

WebXR Mixed Reality requires HTTPS. GitHub Pages gives you free HTTPS and instant refresh-to-update:

1. Create a new public repo named `butcher-blocks` on GitHub (or publish this folder from GitHub Desktop).
2. Go to **Settings → Pages** → set Branch to `main` and `/ (root)` → **Save**.
3. Open `https://<your-username>.github.io/butcher-blocks/` in **Meta Quest 3 Browser** and tap **Enter Mixed Reality (Quest 3)**.

## Quest 3 Mixed Reality Controls

- **Anchor to Kitchen Island / Coffee Table:** Aim the glowing ring at any flat surface and squeeze **Trigger**. Press **Y** (left controller) anytime to reposition the board.
- **Walk 360° Around It:** All movement and pitch/roll directions automatically re-orient to whichever side of the table you're standing on.
- **Direct Wrist-Twist Grab:** Hold **Grip (Squeeze)** to grab the falling piece in mid-air:
  - Slide your hand horizontally to shift it across the `5×5` grid
  - Twist your wrist past ~40° to **snap-rotate 90°** with haptics
  - Flick downward to **Hard Drop**
- **Classic Arcade Controls (Always Active):**
  - **Left Thumbstick:** Move on `(X, Z)` (camera-relative)
  - **Right Thumbstick:** Yaw / Pitch 90°
  - **X / B:** Roll 90°
  - **Right Trigger / A:** Hard Drop
  - **Left Trigger (hold):** Soft Drop

## Desktop Preview Controls

Run `python3 -m http.server 8000` in this folder and open `http://localhost:8000`:
- **Mouse Drag:** Orbit 360° around the butcher block
- **WASD / Arrows:** Move piece (camera-relative)
- **Q / E:** Yaw · **R / F:** Pitch · **Z / C:** Roll
- **Space:** Hard Drop · **Shift:** Soft Drop · **P:** Pause · **M:** Mute

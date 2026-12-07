# pixi-spine-mobile-optimizer

[![CI](https://github.com/jxudndhd/pixi-spine-mobile-optimizer/actions/workflows/ci.yml/badge.svg)](https://github.com/jxudndhd/pixi-spine-mobile-optimizer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-brightgreen)](https://jxudndhd.github.io/pixi-spine-mobile-optimizer/demo/)

High-performance WebGL & 2D Skeletal Animation optimization toolkit for **PixiJS v4** and **pixi-spine** targeting mobile Android WebView / tile-based GPUs (Adreno, Mali).

Built from real-world mobile profiling of a heavy 2D skeletal animation app (`940+ bones`, `1,500+ slots`, multi-layer Spine meshes, and rectangular cut-in masks) where stock PixiJS v4 + pixi-spine struggled with draw-call overhead, GPU pipeline stalls, redundant bone math, offscreen FBO masks, and WebGL memory leaks.

---

## Architecture Overview

```mermaid
flowchart LR
    A["Spine Skeleton (940+ Bones / 1,500+ Slots)"] --> B["ActiveSkeletonPruner\n(O(active) Cache + Uint8Array Mask)"]
    B -->|"Updates only ~12% active bones & constraints"| C["MeshBatchBuffer\n(20B Interleaved Verts + 8-Slot VBO/IBO/VAO Ring)"]
    C -->|"1 Draw Call per Atlas + BlendMode"| D["WebGL Renderer"]
    E["Rectangular Cut-in Masks"] --> F["HardwareScissorMaskManager\n(gl.scissor Fast Path)"]
    F -->|"Zero Offscreen FBO"| D
    G["Android App Switch / Destroy"] --> H["WebGLLeakGuard\n(Mesh GL Cleanup + Context Restore)"]
    H --> D
```

---

## Key Optimizations Included

### 1. Ring-Buffered WebGL Mesh Batching (`src/mesh-batch-renderer.js`)
- Packs consecutive meshes and sprites sharing the same `baseTexture` and `blendMode` into a single pre-allocated **20-byte interleaved vertex buffer** (`float32 x, y, u, v` + `uint32 ABGR packed tint/alpha`, capacity `16,384` verts / `49,152` indices).
- Uses an **8-slot VBO/IBO/VAO Ring Buffer** so `gl.bufferSubData()` rotates across buffers instead of stalling the mobile GPU pipeline waiting for the previous frame to finish.

### 2. Active-Slot / Bone / Constraint Pruning (`src/spine-active-pruner.js`)
- Tracks only visible (active) slots per frame using pre-allocated `Int16Array` and attachment identity checks (`O(activeSlots)` cache hit with zero GC allocations).
- When visibility changes, computes the **transitive closure** across slot bones, mesh-weighted bones, parent chains, pinned bones, and **IK / Transform / Path constraints** into a reusable `Uint8Array` bitmask.
- Skips `updateWorldTransform()` for all inactive bones and constraints.

### 3. Hardware `gl.scissor()` Masking (`src/hardware-scissor-mask.js`)
- Includes `detectSolidRectangle()` pixel-buffer verification to identify 100%-solid axis-aligned rectangular masks.
- Swaps expensive `PIXI.Sprite` masks (which allocate full-screen offscreen FBOs via `SpriteMaskFilter` in PixiJS v4) with `PIXI.Graphics` rectangles so PixiJS uses hardware `gl.scissor()`.

### 4. GPU Memory Leak Patch & WebGL Context Recovery (`src/webgl-leak-guard.js`)
- Patches `PIXI.mesh.Mesh.prototype.destroy` to explicitly release `_glDatas` (`vao`, `vertexBuffer`, `uvBuffer`, `indexBuffer`).
- Handles `webglcontextlost` / `webglcontextrestored` on mobile WebViews by invalidating stale `_glTextures` handles and re-uploading `BaseTextureCache` entries cleanly.

---

## Real-World Case Study Results

| Optimization Area | Before | After |
|---|---|---|
| Active Bone Transforms (943-bone rig, ~110 visible slots) | 943 bones / frame | ~120 active bones / frame (~87% pruned) |
| Skinned Mesh Draw Calls (same atlas + blend mode) | 1 draw call per slot (~100+) | 1–3 batched draw calls |
| Cut-in Rectangular Masking | Full-screen FBO `SpriteMaskFilter` | Hardware `gl.scissor()` (0 FBO passes) |
| Asset & Package Footprint (companion pipeline) | 128.55 MB APK (180.18 MB img) | 83.04 MB APK (121.36 MB img, **-35.4%**) |

---

## Quick Start

```js
import {
  installAllOptimizations,
  HardwareScissorMaskManager,
  attachWebGLContextRecovery,
} from './src/index.js';

// 1. Install PixiJS v4 + pixi-spine patches at boot
installAllOptimizations(window.PIXI, {
  batch: { ringSize: 8, maxVerts: 16384, maxIndices: 49152 },
  pruner: { minBoneThreshold: 64 },
});

// 2. Attach WebGL context loss/restore guard to your canvas
attachWebGLContextRecovery(canvas, window.PIXI, {
  onContextRestored: ({ reuploaded }) => {
    console.log(`Restored ${reuploaded} textures after WebGL context loss.`);
  },
});

// 3. Register verified 100%-solid rectangular masks for hardware gl.scissor()
const maskMgr = new HardwareScissorMaskManager({
  cutin_zoom: { x: 0, y: 0, w: 277, h: 245 },
  hud_panel: { x: 40, y: 101, w: 276, h: 298 },
});
```

---

## Interactive Benchmark Demo & Tests

- **Run Node.js unit tests & CPU microbenchmark**:
  ```bash
  npm test
  ```
- **Open interactive browser demo**:
  Open `demo/index.html` in any modern browser to toggle Active-Slot Pruning and Ring-Buffered Mesh Batching live on a simulated 950-bone / 1,500-slot rig.

## License

MIT

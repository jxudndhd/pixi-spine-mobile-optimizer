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
    B -->|"Updates only active bones & constraints\n(177-445 / 972 ops in bench)"| C["MeshBatchBuffer\n(20B Interleaved Verts + 8-Slot VBO/IBO/VAO Ring)"]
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

## Reproducible Benchmarks

Measured directly via `npm run bench` (Node.js v26.13.0, 5,000 frames on a synthetic 950-bone / 1,500-slot / 22-constraint rig):

| Benchmark | Unoptimized | Optimized | Measured Gain |
|---|---|---|---|
| `ActiveSkeletonPruner` (60 active slots) | 972 ops/frame (133.47 ms) | 177 ops/frame (60.87 ms) | **2.19x faster** (5,000/5,000 cache hits) |
| `ActiveSkeletonPruner` (120 active slots) | 972 ops/frame (142.66 ms) | 334 ops/frame (90.91 ms) | **1.57x faster** (5,000/5,000 cache hits) |
| `ActiveSkeletonPruner` (240 active slots) | 972 ops/frame (128.12 ms) | 445 ops/frame (86.27 ms) | **1.49x faster** (5,000/5,000 cache hits) |
| `MeshBatchBuffer` (120 meshes × 12 verts, 2 atlases) | 120 draw calls/frame | 2 draw calls/frame | **60x fewer draw calls** (0.025 ms/frame CPU packing) |
| Companion Android APK footprint (production pass) | 128.55 MB (180.18 MB img) | 83.04 MB (121.36 MB img) | **-45.51 MB (-35.4%)** |

> Run `npm run bench` locally to reproduce these CPU metrics on your hardware, or open the [Live WebGL1 Benchmark Demo](https://jxudndhd.github.io/pixi-spine-mobile-optimizer/demo/) to measure real `gl.drawElements()` and `gl.scissor()` behavior on your GPU.

---

## Design Trade-offs & Limitations

- **Small skeletons (`<= 64` bones):** `ActiveSkeletonPruner` intentionally bypasses pruning (`minBoneThreshold: 64`) because scanning active slot arrays and maintaining bitmasks costs more than directly updating a small rig.
- **Deep parent chains:** As shown in the `120` vs `240` active-slot rows above, actual speedup depends on how widely visible slots are scattered across subtrees—activating a leaf bone must also mark its entire ancestor chain and any linked IK/Transform/Path constraints.
- **Ring buffer memory overhead:** Allocating 8 VBO/IBO pairs at `16,384` verts (`320 KB`) + `49,152` uint16 indices (`96 KB`) uses `3.25 MB` (`3,407,872` bytes) of GPU/CPU buffer memory. This is a deliberate trade-off to avoid driver-level `bufferSubData` synchronization stalls on mobile tile-based GPUs; lower `ringSize` to `3–4` if targeting extremely tight RAM budgets.
- **`TRIANGLE_STRIP` and oversized meshes:** `MeshRenderer.prototype.render` batches `TRIANGLES` meshes only. `TRIANGLE_STRIP` meshes or meshes exceeding `maxVerts` flush the pending batch and fall back cleanly to PixiJS's original renderer.
- **Hardware `gl.scissor()` scope:** `HardwareScissorMaskManager` only accelerates **100%-solid, axis-aligned rectangular masks** verified by `detectSolidRectangle()`. Rotated, rounded, or feathered masks automatically fall back to PixiJS's standard `SpriteMaskFilter` FBO pass.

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

## Interactive WebGL Demo, Benchmarks & Tests

- **Run unit tests**:
  ```bash
  npm test
  ```
- **Run reproducible CPU benchmark**:
  ```bash
  npm run bench
  ```
- **Open live WebGL1 benchmark**:
  Visit [https://jxudndhd.github.io/pixi-spine-mobile-optimizer/demo/](https://jxudndhd.github.io/pixi-spine-mobile-optimizer/demo/) or open `demo/index.html` locally to toggle 8-Ring WebGL Mesh Batching, 950-bone Active Pruning, and hardware `gl.scissor()` clipping live on your GPU.

## License

MIT

import { performance } from 'node:perf_hooks';
import { ActiveSkeletonPruner, MeshBatchBuffer } from '../src/index.js';

const TOTAL_BONES = 950;
const TOTAL_SLOTS = 1500;
const FRAMES = 5000;

function createSyntheticRig() {
  const bones = [];
  for (let i = 0; i < TOTAL_BONES; i++) {
    const parent = i === 0 ? null : bones[Math.floor((i - 1) / 3)];
    bones.push({
      data: { index: i },
      parent,
      x: (i % 40) * 8,
      y: Math.floor(i / 40) * 8,
      rot: 0.05,
      a: 1, b: 0, c: 0, d: 1, wx: 0, wy: 0,
      updateWorldTransform() {
        const cos = Math.cos(this.rot);
        const sin = Math.sin(this.rot);
        if (this.parent) {
          this.a = this.parent.a * cos - this.parent.b * sin;
          this.b = this.parent.a * sin + this.parent.b * cos;
          this.c = -this.b;
          this.d = this.a;
          this.wx = this.parent.wx + this.x * this.parent.a + this.y * this.parent.c;
          this.wy = this.parent.wy + this.x * this.parent.b + this.y * this.parent.d;
        } else {
          this.a = cos; this.b = sin; this.c = -sin; this.d = cos;
          this.wx = this.x; this.wy = this.y;
        }
      },
    });
  }

  const slots = [];
  for (let i = 0; i < TOTAL_SLOTS; i++) {
    slots.push({
      bone: bones[(i * 7) % TOTAL_BONES],
      attachment: { name: `slot_${i}` },
    });
  }

  // Add realistic IK and Transform constraints across subtrees
  const ikConstraints = [];
  const transformConstraints = [];
  for (let i = 0; i < 12; i++) {
    const b1 = bones[20 + i * 25];
    const b2 = bones[21 + i * 25];
    const target = bones[800 + i * 5];
    ikConstraints.push({
      bones: [b1, b2],
      target,
      update() {
        b1.rot += 0.0001;
        b2.rot -= 0.0001;
      },
    });
  }
  for (let i = 0; i < 10; i++) {
    const b = bones[50 + i * 30];
    const target = bones[860 + i * 4];
    transformConstraints.push({
      bones: [b],
      target,
      update() {
        b.x = target.x * 0.5;
      },
    });
  }

  return {
    bones,
    slots,
    ikConstraints,
    transformConstraints,
    pathConstraints: [],
    _updateCache: [...bones, ...ikConstraints, ...transformConstraints],
  };
}

function runPrunerBenchmark(activeSlotCount) {
  const skBaseline = createSyntheticRig();
  const skPruned = createSyntheticRig();
  const pruner = new ActiveSkeletonPruner({ minBoneThreshold: 64 });

  const activeIndices = new Int16Array(activeSlotCount);
  for (let i = 0; i < activeSlotCount; i++) activeIndices[i] = i;

  // Warmup
  for (let f = 0; f < 200; f++) {
    for (let i = 0; i < skBaseline._updateCache.length; i++) {
      const it = skBaseline._updateCache[i];
      if (it.update) it.update(); else it.updateWorldTransform();
    }
    pruner.prepareActiveCache(skPruned, activeIndices, activeSlotCount);
    pruner.updateWorldTransformPruned(skPruned);
  }

  const t0 = performance.now();
  let baseOps = 0;
  for (let f = 0; f < FRAMES; f++) {
    const uc = skBaseline._updateCache;
    for (let i = 0; i < uc.length; i++) {
      const it = uc[i];
      if (it.update) it.update(); else it.updateWorldTransform();
      baseOps++;
    }
  }
  const baseMs = performance.now() - t0;

  pruner.cacheHits = 0;
  pruner.cacheRebuilds = 0;
  const t1 = performance.now();
  let prunedOps = 0;
  for (let f = 0; f < FRAMES; f++) {
    pruner.prepareActiveCache(skPruned, activeIndices, activeSlotCount);
    prunedOps += pruner.updateWorldTransformPruned(skPruned);
  }
  const prunedMs = performance.now() - t1;

  return {
    activeSlotCount,
    totalItemsPerFrame: skBaseline._updateCache.length,
    prunedItemsPerFrame: Math.round(prunedOps / FRAMES),
    baseMs: Number(baseMs.toFixed(2)),
    prunedMs: Number(prunedMs.toFixed(2)),
    speedup: Number((baseMs / prunedMs).toFixed(2)),
    cacheHits: pruner.cacheHits,
  };
}

function runBatchBenchmark(meshCount = 120, atlasCount = 2) {
  const batch = new MeshBatchBuffer({ ringSize: 8, maxVerts: 16384, maxIndices: 49152 });
  const atlases = Array.from({ length: atlasCount }, (_, i) => ({ id: i }));

  // Build 120 12-vertex skinned meshes grouped by atlas (typical Spine draw order)
  const meshes = [];
  const verts = new Float32Array(24);
  const uvs = new Float32Array(24);
  for (let i = 0; i < 12; i++) {
    verts[i * 2] = (i % 4) * 16;
    verts[i * 2 + 1] = Math.floor(i / 4) * 16;
    uvs[i * 2] = (i % 4) / 3;
    uvs[i * 2 + 1] = Math.floor(i / 4) / 2;
  }
  const indices = new Uint16Array([
    0, 1, 4, 1, 5, 4, 1, 2, 5, 2, 6, 5, 2, 3, 6, 3, 7, 6,
    4, 5, 8, 5, 9, 8, 5, 6, 9, 6, 10, 9, 6, 7, 10, 7, 11, 10,
  ]);
  const wt = { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 };

  for (let i = 0; i < meshCount; i++) {
    const atlas = atlases[Math.floor((i * atlasCount) / meshCount)];
    meshes.push({
      vertices: verts,
      uvs,
      indices,
      worldTransform: wt,
      texture: atlas,
      baseTex: atlas,
      blendMode: 0,
      tint: 0xffffff,
      alpha: 1,
      pma: true,
    });
  }

  const t0 = performance.now();
  batch.resetStats();
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < meshes.length; i++) {
      batch.pushMesh(meshes[i]);
    }
    batch.flush();
  }
  const elapsedMs = performance.now() - t0;

  return {
    meshCount,
    atlasCount,
    unbatchedDrawCallsPerFrame: meshCount,
    batchedDrawCallsPerFrame: Math.round(batch.stats.drawCalls / FRAMES),
    vertsPerFrame: Math.round(batch.stats.batchedVerts / FRAMES),
    totalMs: Number(elapsedMs.toFixed(2)),
    msPerFrame: Number((elapsedMs / FRAMES).toFixed(4)),
  };
}

console.log(`Node ${process.version} | ${FRAMES} frames | Rig: ${TOTAL_BONES} bones, ${TOTAL_SLOTS} slots, 22 constraints`);
console.log('\n--- 1. ActiveSkeletonPruner (Unpruned vs Pruned) ---');
for (const active of [60, 120, 240]) {
  const r = runPrunerBenchmark(active);
  console.log(
    `Active slots=${String(r.activeSlotCount).padStart(3)}: ` +
    `${r.totalItemsPerFrame} -> ${String(r.prunedItemsPerFrame).padStart(3)} ops/frame | ` +
    `${r.baseMs}ms -> ${r.prunedMs}ms (${r.speedup}x faster, cacheHits=${r.cacheHits}/${FRAMES})`
  );
}

console.log('\n--- 2. MeshBatchBuffer (Packing + Draw Call Coalescing) ---');
const bRes = runBatchBenchmark(120, 2);
console.log(
  `120 meshes (12 verts each, 2 atlases): ` +
  `${bRes.unbatchedDrawCallsPerFrame} -> ${bRes.batchedDrawCallsPerFrame} draw calls/frame | ` +
  `${bRes.vertsPerFrame} verts/frame packed in ${bRes.msPerFrame}ms/frame (${bRes.totalMs}ms / ${FRAMES} frames)`
);

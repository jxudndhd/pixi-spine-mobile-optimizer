import assert from 'node:assert/strict';
import {
  MeshBatchBuffer,
  packTintAlphaABGR,
  installMeshBatchRenderer,
  ActiveSkeletonPruner,
  installSpineActivePruner,
  HardwareScissorMaskManager,
  destroyMeshGLResources,
  installMeshGLDestroyPatch,
} from '../src/index.js';

console.log('=== Running pixi-spine-mobile-optimizer verification suite ===');

// 1. Test ABGR packing with premultiplied alpha
{
  const whiteOpaque = packTintAlphaABGR(0xffffff, 1.0, true);
  assert.equal(whiteOpaque, 0xffffffff);
  const redHalfPMA = packTintAlphaABGR(0xff0000, 0.5, true);
  assert.equal((redHalfPMA >>> 24) & 0xff, 128);
  assert.equal(redHalfPMA & 0xff, 128);
  assert.equal((redHalfPMA >>> 8) & 0xff, 0);
  console.log('[PASS] packTintAlphaABGR (opaque + PMA)');
}

// 2. Test Ring-Buffered MeshBatchBuffer batching & state-change flushing
{
  const batch = new MeshBatchBuffer({ ringSize: 8, maxVerts: 128, maxIndices: 256 });
  const texA = { id: 'atlasA' };
  const texB = { id: 'atlasB' };
  const flushes = [];

  const quad = {
    vertices: [0, 0, 10, 0, 10, 10, 0, 10],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    indices: [0, 1, 2, 0, 2, 3],
    blendMode: 0,
  };

  // Push 10 quads sharing atlasA -> should NOT flush yet (1 single batch!)
  for (let i = 0; i < 10; i++) {
    batch.pushMesh({ ...quad, texture: texA, baseTex: texA }, (p) => flushes.push(p));
  }
  assert.equal(flushes.length, 0);
  assert.equal(batch.vertCount, 40);
  assert.equal(batch.indexCount, 60);

  // Push quad with atlasB -> triggers flush #1 (ringSlot 0)
  batch.pushMesh({ ...quad, texture: texB, baseTex: texB }, (p) => flushes.push(p));
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].ringSlot, 0);
  assert.equal(flushes[0].vertCount, 40);

  // Final flush -> ringSlot 1
  batch.flush((p) => flushes.push(p));
  assert.equal(flushes.length, 2);
  assert.equal(flushes[1].ringSlot, 1);
  assert.equal(batch.stats.submittedMeshes, 11);
  assert.equal(batch.stats.drawCalls, 2);

  // Verify ring index wraps smoothly at ringSize=8
  for (let i = 0; i < 10; i++) {
    batch.pushMesh({ ...quad, texture: texA, baseTex: texA });
    batch.flush();
  }
  assert.equal(batch.ringIndex, (2 + 10) % 8);
  console.log('[PASS] MeshBatchBuffer batching + 8-slot ring buffer rotation');
}

// 3. Test ActiveSkeletonPruner on 950-bone skeleton with IK & Transform constraints
{
  const bones = [];
  let updateOps = 0;
  for (let i = 0; i < 950; i++) {
    const parent = i === 0 ? null : bones[Math.floor((i - 1) / 3)];
    bones.push({
      data: { index: i },
      parent,
      updateWorldTransform() {
        updateOps++;
      },
    });
  }

  const slots = [];
  for (let i = 0; i < 1500; i++) {
    slots.push({
      bone: bones[(i * 7) % 950],
      attachment: { name: `att_${i}` },
    });
  }

  // Add an IK constraint linking active bone 10 to target bone 900
  const ikTarget = bones[900];
  const ikConstraints = [{ bones: [bones[10]], target: ikTarget, update() { updateOps++; } }];

  const skeleton = {
    bones,
    slots,
    ikConstraints,
    transformConstraints: [],
    pathConstraints: [],
    _updateCache: [...bones, ...ikConstraints],
  };

  const pruner = new ActiveSkeletonPruner({ minBoneThreshold: 64 });
  const activeIndices = new Int16Array([0, 1, 2, 3, 4]); // Only 5 visible slots
  // Make sure slot 1 references bone 10 to trigger IK constraint closure!
  slots[1].bone = bones[10];

  const enabled = pruner.prepareActiveCache(skeleton, activeIndices, activeIndices.length);
  assert.equal(enabled, true);
  assert.equal(pruner.cacheRebuilds, 1);
  assert.equal(skeleton._activeBoneMask[10], 1);
  assert.equal(skeleton._activeBoneMask[900], 1, 'IK target bone must be marked active via transitive closure');
  assert.equal(ikConstraints[0]._pruneActive, 1);
  assert.ok(skeleton._activeBoneCount < 50, `Expected heavy pruning, got ${skeleton._activeBoneCount} active bones`);

  // Second frame with same visible slots -> must hit zero-allocation cache!
  pruner.prepareActiveCache(skeleton, activeIndices, activeIndices.length);
  assert.equal(pruner.cacheHits, 1);
  assert.equal(pruner.cacheRebuilds, 1);

  updateOps = 0;
  const updated = pruner.updateWorldTransformPruned(skeleton);
  assert.equal(updated, updateOps);
  assert.ok(updated < 50, `Updated ${updated} items instead of 951`);
  console.log(`[PASS] ActiveSkeletonPruner (${updated} / 951 updates, IK closure verified, cache hit verified)`);
}

// 4. Test HardwareScissorMaskManager pixel detector
{
  const w = 10, h = 10;
  const solid = new Uint8Array(w * h * 4);
  for (let y = 2; y <= 7; y++) {
    for (let x = 1; x <= 8; x++) {
      const idx = (y * w + x) * 4;
      solid[idx] = solid[idx + 1] = solid[idx + 2] = solid[idx + 3] = 255;
    }
  }
  const rect = HardwareScissorMaskManager.detectSolidRectangle(solid, w, h);
  assert.deepEqual(rect, { x: 1, y: 2, w: 8, h: 6 });

  // Punch a 1-pixel hole -> must return null (fallback to FBO SpriteMaskFilter)
  solid[(4 * w + 4) * 4 + 3] = 0;
  assert.equal(HardwareScissorMaskManager.detectSolidRectangle(solid, w, h), null);
  console.log('[PASS] HardwareScissorMaskManager solid-rectangle verification');
}

// 5. Test GPU Mesh Destroy Leak Guard
{
  let destroyed = 0;
  const makeBuf = () => ({ destroy() { destroyed++; } });
  const fakeMesh = {
    _glDatas: {
      1: { vao: makeBuf(), vertexBuffer: makeBuf(), uvBuffer: makeBuf(), indexBuffer: makeBuf() },
    },
  };
  const freed = destroyMeshGLResources(fakeMesh);
  assert.equal(freed, 1);
  assert.equal(destroyed, 4);
  assert.deepEqual(fakeMesh._glDatas, {});
  console.log('[PASS] WebGL Mesh GL buffer leak guard');
}

// 6. Test installMeshBatchRenderer (render, renderSprite, TRIANGLE_STRIP fallback)
{
  let origRenderCalls = 0;
  let glDrawCalls = 0;

  function MockMeshRenderer(renderer) { this.renderer = renderer; }
  MockMeshRenderer.prototype.onContextChange = function () {};
  MockMeshRenderer.prototype.render = function () { origRenderCalls++; };
  MockMeshRenderer.prototype.destroy = function () {};

  const mockGl = {
    STREAM_DRAW: 1, FLOAT: 2, UNSIGNED_BYTE: 3, ARRAY_BUFFER: 4, ELEMENT_ARRAY_BUFFER: 5,
    TRIANGLES: 6, UNSIGNED_SHORT: 7,
    bindBuffer() {},
    bufferSubData() {},
    drawElements() { glDrawCalls++; },
  };
  const mockVao = () => ({ addIndex() { return this; }, addAttribute() { return this; }, destroy() {} });
  const mockPIXI = {
    Shader: function () { this.attributes = { aVertexPosition: 0, aTextureCoord: 1, aColor: 2 }; this.uniforms = {}; this.destroy = () => {}; },
    glCore: { GLBuffer: { createVertexBuffer: () => ({ buffer: {}, destroy() {} }), createIndexBuffer: () => ({ buffer: {}, destroy() {} }) } },
    mesh: { Mesh: { DRAW_MODES: { TRIANGLES: 0, TRIANGLE_STRIP: 1 } }, MeshRenderer: MockMeshRenderer },
    utils: { correctBlendMode: (b) => b },
  };

  assert.equal(installMeshBatchRenderer(mockPIXI, { ringSize: 4 }), true);
  const mr = new MockMeshRenderer({
    gl: mockGl,
    createVao: mockVao,
    bindVao() {},
    bindShader() {},
    bindTexture: () => 0,
    state: { setBlendMode() {} },
    _activeRenderTarget: { projectionMatrix: { toArray: () => [] } },
  });
  mr.onContextChange();

  const baseTex = { premultipliedAlpha: true };
  const tex = { valid: true, baseTexture: baseTex, _uvs: { uvsFloat32: [0, 0, 1, 0, 1, 1, 0, 1] } };
  const triMesh = {
    drawMode: 0, _texture: tex,
    vertices: [0, 0, 10, 0, 10, 10], uvs: [0, 0, 1, 0, 1, 1], indices: [0, 1, 2],
    blendMode: 0, tint: 0xffffff, worldAlpha: 1,
  };
  mr.render(triMesh);
  mr.renderSprite({ _texture: tex, vertexData: [0, 0, 10, 0, 10, 10, 0, 10], blendMode: 0, tint: 0xffffff, worldAlpha: 1 });
  assert.equal(glDrawCalls, 0, 'Mesh + Sprite sharing atlas should stay in 1 batch before flush');

  // TRIANGLE_STRIP should flush pending batch first, then call origRender
  mr.render({ ...triMesh, drawMode: 1 });
  assert.equal(glDrawCalls, 1);
  assert.equal(origRenderCalls, 1);
  console.log('[PASS] installMeshBatchRenderer (render + renderSprite + TRIANGLE_STRIP fallback)');
}

// 7. Test installSpineActivePruner updateWorldTransform hook
{
  let origUpdates = 0;
  function MockSkeleton() {
    this.bones = [];
    for (let i = 0; i < 80; i++) {
      this.bones.push({ data: { index: i }, parent: i === 0 ? null : this.bones[0], updateWorldTransform() { this._u = (this._u || 0) + 1; } });
    }
    this.slots = [{ bone: this.bones[5], attachment: { name: 'a' } }];
    this.ikConstraints = [];
    this.transformConstraints = [];
    this.pathConstraints = [];
    this._updateCache = this.bones;
  }
  MockSkeleton.prototype.updateWorldTransform = function () { origUpdates++; };

  const mockPIXI = { spine: { core: { Skeleton: MockSkeleton } } };
  assert.equal(installSpineActivePruner(mockPIXI, { minBoneThreshold: 64 }), true);

  const sk = new MockSkeleton();
  // Without prepareActiveCache -> delegates to original updateWorldTransform
  sk.updateWorldTransform();
  assert.equal(origUpdates, 1);

  // With prepareActiveCache -> uses pruned update (only root + bone 5 = 2 bones!)
  sk.prepareActiveCache(new Int16Array([0]), 1);
  const updatedCount = sk.updateWorldTransform();
  assert.equal(updatedCount, 2);
  assert.equal(origUpdates, 1);
  console.log('[PASS] installSpineActivePruner (updateWorldTransform hook + fallback)');
}

console.log('=== ALL pixi-spine-mobile-optimizer TESTS PASSED ===');

/**
 * Ring-Buffered WebGL Mesh & Sprite Batch Renderer for PixiJS v4
 *
 * Solves mobile GPU draw-call overhead and GPU pipeline stalls when rendering
 * hundreds of skinned 2D meshes (such as complex Spine characters) by:
 *  1. Packing vertices into a single pre-allocated 20-byte interleaved buffer
 *     (float32 x, y, u, v + uint32 packed ABGR color).
 *  2. Batching consecutive meshes and sprites that share baseTexture + blendMode
 *     into a single gl.drawElements() call.
 *  3. Rotating across an N-slot Ring Buffer of VBO/IBO/VAO objects (default: 8)
 *     so gl.bufferSubData() never stalls waiting for in-flight GPU frames on
 *     tile-based mobile GPUs (Adreno / Mali / Apple).
 */

export const BATCH_VERTEX_SHADER = [
  'attribute vec2 aVertexPosition;',
  'attribute vec2 aTextureCoord;',
  'attribute vec4 aColor;',
  'uniform mat3 projectionMatrix;',
  'varying vec2 vTextureCoord;',
  'varying vec4 vColor;',
  'void main(void) {',
  '  gl_Position = vec4((projectionMatrix * vec3(aVertexPosition, 1.0)).xy, 0.0, 1.0);',
  '  vTextureCoord = aTextureCoord;',
  '  vColor = aColor;',
  '}',
].join('\n');

export const BATCH_FRAGMENT_SHADER = [
  'varying vec2 vTextureCoord;',
  'varying vec4 vColor;',
  'uniform sampler2D uSampler;',
  'void main(void) {',
  '  gl_FragColor = texture2D(uSampler, vTextureCoord) * vColor;',
  '}',
].join('\n');

/**
 * Pack RGB tint (0xRRGGBB) + alpha (0..1) into little-endian ABGR uint32.
 * Supports premultiplied alpha (PMA) textures used by PixiJS / Spine atlases.
 */
export function packTintAlphaABGR(tint, alpha, premultipliedAlpha = true) {
  const r = ((tint >> 16) & 0xff) / 255;
  const g = ((tint >> 8) & 0xff) / 255;
  const b = (tint & 0xff) / 255;
  const cr = premultipliedAlpha !== false ? r * alpha : r;
  const cg = premultipliedAlpha !== false ? g * alpha : g;
  const cb = premultipliedAlpha !== false ? b * alpha : b;

  let r8 = (cr * 255 + 0.5) | 0;
  let g8 = (cg * 255 + 0.5) | 0;
  let b8 = (cb * 255 + 0.5) | 0;
  let a8 = (alpha * 255 + 0.5) | 0;

  if (r8 < 0) r8 = 0; else if (r8 > 255) r8 = 255;
  if (g8 < 0) g8 = 0; else if (g8 > 255) g8 = 255;
  if (b8 < 0) b8 = 0; else if (b8 > 255) b8 = 255;
  if (a8 < 0) a8 = 0; else if (a8 > 255) a8 = 255;

  return ((a8 << 24) | (b8 << 16) | (g8 << 8) | r8) >>> 0;
}

/**
 * Standalone CPU-side batch accumulator & ring-index tracker.
 * Used directly by the PixiJS v4 MeshRenderer patch and testable in Node.js.
 */
export class MeshBatchBuffer {
  constructor(options = {}) {
    this.maxVerts = options.maxVerts ?? 16384;
    this.maxIndices = options.maxIndices ?? 49152;
    this.ringSize = options.ringSize ?? 8;

    // 5 x 32-bit words = 20 bytes per vertex: x, y, u, v, packedColor
    this.buffer = new ArrayBuffer(this.maxVerts * 20);
    this.float32 = new Float32Array(this.buffer);
    this.uint32 = new Uint32Array(this.buffer);
    this.indices = new Uint16Array(this.maxIndices);

    this.vertCount = 0;
    this.indexCount = 0;
    this.ringIndex = 0;
    this.baseTex = null;
    this.texture = null;
    this.blendMode = 0;

    // Telemetry counters
    this.stats = {
      drawCalls: 0,
      submittedMeshes: 0,
      batchedVerts: 0,
    };
  }

  resetStats() {
    this.stats.drawCalls = 0;
    this.stats.submittedMeshes = 0;
    this.stats.batchedVerts = 0;
  }

  /**
   * Append an indexed mesh (vertices [x0,y0,...], uvs [u0,v0,...], indices) into the batch.
   * Calls `onFlush(batch)` automatically when state changes or capacity is reached.
   */
  pushMesh({ vertices, uvs, indices, worldTransform, texture, baseTex, blendMode, tint = 0xffffff, alpha = 1, pma = true }, onFlush) {
    const vCount = vertices.length >> 1;
    const iCount = indices.length;
    if (vCount === 0 || iCount === 0) return;

    if (
      this.vertCount > 0 &&
      (baseTex !== this.baseTex ||
        blendMode !== this.blendMode ||
        this.vertCount + vCount > this.maxVerts ||
        this.indexCount + iCount > this.maxIndices)
    ) {
      this.flush(onFlush);
    }

    if (this.vertCount === 0) {
      this.texture = texture;
      this.baseTex = baseTex;
      this.blendMode = blendMode;
    }

    const color = packTintAlphaABGR(tint, alpha, pma);
    const f32 = this.float32;
    const u32 = this.uint32;
    const idxBuf = this.indices;
    const baseVert = this.vertCount;

    const a = worldTransform ? worldTransform.a : 1;
    const b = worldTransform ? worldTransform.b : 0;
    const c = worldTransform ? worldTransform.c : 0;
    const d = worldTransform ? worldTransform.d : 1;
    const tx = worldTransform ? worldTransform.tx : 0;
    const ty = worldTransform ? worldTransform.ty : 0;

    let offset = baseVert * 5;
    for (let i = 0; i < vCount; i++) {
      const vi = i << 1;
      const lx = vertices[vi];
      const ly = vertices[vi + 1];
      f32[offset] = a * lx + c * ly + tx;
      f32[offset + 1] = b * lx + d * ly + ty;
      f32[offset + 2] = uvs[vi];
      f32[offset + 3] = uvs[vi + 1];
      u32[offset + 4] = color;
      offset += 5;
    }

    let ioff = this.indexCount;
    for (let i = 0; i < iCount; i++) {
      idxBuf[ioff + i] = baseVert + indices[i];
    }

    this.vertCount += vCount;
    this.indexCount += iCount;
    this.stats.submittedMeshes++;
    this.stats.batchedVerts += vCount;
  }

  /**
   * Flush accumulated geometry and advance ring buffer slot.
   */
  flush(onFlush) {
    if (this.indexCount === 0) return null;

    const ringSlot = this.ringIndex;
    this.ringIndex = (ringSlot + 1) % this.ringSize;
    this.stats.drawCalls++;

    const payload = {
      ringSlot,
      vertCount: this.vertCount,
      indexCount: this.indexCount,
      vertexData: this.float32.subarray(0, this.vertCount * 5),
      indexData: this.indices.subarray(0, this.indexCount),
      texture: this.texture,
      baseTex: this.baseTex,
      blendMode: this.blendMode,
    };

    if (typeof onFlush === 'function') {
      onFlush(payload);
    }

    this.vertCount = 0;
    this.indexCount = 0;
    this.texture = null;
    this.baseTex = null;
    return payload;
  }
}

/**
 * Install the Ring-Buffered Mesh Batch Renderer onto PixiJS v4's `PIXI.mesh.MeshRenderer`.
 * Safe to call once at boot before creating the WebGLRenderer.
 */
export function installMeshBatchRenderer(PIXI, options = {}) {
  const MeshRenderer = PIXI?.mesh?.MeshRenderer;
  if (!MeshRenderer || MeshRenderer.prototype._ringBatchPatched) return false;

  const ringSize = options.ringSize ?? 8;
  const maxVerts = options.maxVerts ?? 16384;
  const maxIndices = options.maxIndices ?? 49152;

  const origOnContextChange = MeshRenderer.prototype.onContextChange;
  const origRender = MeshRenderer.prototype.render;
  const origDestroy = MeshRenderer.prototype.destroy;

  MeshRenderer.prototype.onContextChange = function onContextChange() {
    origOnContextChange.call(this);
    const gl = this.renderer.gl;
    this._batch = new MeshBatchBuffer({ ringSize, maxVerts, maxIndices });
    this.batchShader = new PIXI.Shader(gl, BATCH_VERTEX_SHADER, BATCH_FRAGMENT_SHADER);

    this._batchVbos = [];
    this._batchIbos = [];
    this._batchVaos = [];
    for (let i = 0; i < ringSize; i++) {
      const vbo = PIXI.glCore.GLBuffer.createVertexBuffer(gl, this._batch.buffer, gl.STREAM_DRAW);
      const ibo = PIXI.glCore.GLBuffer.createIndexBuffer(gl, this._batch.indices, gl.STREAM_DRAW);
      const vao = this.renderer.createVao()
        .addIndex(ibo)
        .addAttribute(vbo, this.batchShader.attributes.aVertexPosition, gl.FLOAT, false, 20, 0)
        .addAttribute(vbo, this.batchShader.attributes.aTextureCoord, gl.FLOAT, false, 20, 8)
        .addAttribute(vbo, this.batchShader.attributes.aColor, gl.UNSIGNED_BYTE, true, 20, 16);
      this._batchVbos.push(vbo);
      this._batchIbos.push(ibo);
      this._batchVaos.push(vao);
    }
  };

  MeshRenderer.prototype.render = function render(mesh) {
    const texture = mesh._texture;
    const drawModeTriangles = PIXI.mesh.Mesh.DRAW_MODES ? PIXI.mesh.Mesh.DRAW_MODES.TRIANGLES : 0;

    if (
      !this._batch ||
      !this._batchVaos ||
      !texture ||
      !texture.valid ||
      mesh.drawMode !== drawModeTriangles ||
      !mesh.vertices ||
      !mesh.uvs ||
      !mesh.indices
    ) {
      this.flush();
      if (typeof origRender === 'function') origRender.call(this, mesh);
      return;
    }

    const vCount = mesh.vertices.length >> 1;
    const iCount = mesh.indices.length;
    if (vCount === 0 || iCount === 0) return;

    if (vCount > this._batch.maxVerts || iCount > this._batch.maxIndices) {
      this.flush();
      if (typeof origRender === 'function') origRender.call(this, mesh);
      return;
    }

    const baseTex = texture.baseTexture;
    const pma = baseTex ? baseTex.premultipliedAlpha : true;
    const blendMode = PIXI.utils?.correctBlendMode
      ? PIXI.utils.correctBlendMode(mesh.blendMode, pma)
      : mesh.blendMode || 0;

    this._batch.pushMesh(
      {
        vertices: mesh.vertices,
        uvs: mesh.uvs,
        indices: mesh.indices,
        worldTransform: mesh.worldTransform,
        texture,
        baseTex,
        blendMode,
        tint: mesh.tint !== undefined ? mesh.tint : 0xffffff,
        alpha: mesh.worldAlpha !== undefined ? mesh.worldAlpha : 1,
        pma,
      },
      () => this.flush()
    );
  };

  const QUAD_INDICES = [0, 1, 2, 0, 2, 3];

  MeshRenderer.prototype.renderSprite = function renderSprite(sprite) {
    const texture = sprite._texture;
    if (!this._batch || !this._batchVaos || !texture || !texture.valid) return;
    const uvs = texture._uvs;
    const vd = sprite.vertexData;
    if (!uvs || !vd) return;

    const baseTex = texture.baseTexture;
    const pma = baseTex ? baseTex.premultipliedAlpha : true;
    const blendMode = PIXI.utils?.correctBlendMode
      ? PIXI.utils.correctBlendMode(sprite.blendMode, pma)
      : sprite.blendMode || 0;

    const quadUvs = uvs.uvsFloat32 || [uvs.x0, uvs.y0, uvs.x1, uvs.y1, uvs.x2, uvs.y2, uvs.x3, uvs.y3];

    this._batch.pushMesh(
      {
        vertices: vd,
        uvs: quadUvs,
        indices: QUAD_INDICES,
        worldTransform: null, // sprite.vertexData is already in world coordinates
        texture,
        baseTex,
        blendMode,
        tint: sprite.tint !== undefined ? sprite.tint : 0xffffff,
        alpha: sprite.worldAlpha !== undefined ? sprite.worldAlpha : 1,
        pma,
      },
      () => this.flush()
    );
  };

  MeshRenderer.prototype.flush = function flush() {
    if (!this._batch || !this._batchVaos) return;
    const renderer = this.renderer;
    const gl = renderer.gl;

    this._batch.flush((payload) => {
      if (!this.batchShader || !payload.texture || !payload.texture.valid) return;
      const vao = this._batchVaos[payload.ringSlot];
      const vbo = this._batchVbos[payload.ringSlot];
      const ibo = this._batchIbos[payload.ringSlot];

      if (payload.baseTex && renderer.textureGC) {
        payload.baseTex.touched = renderer.textureGC.count;
      }

      renderer.bindVao(vao);
      renderer.bindShader(this.batchShader);
      this.batchShader.uniforms.projectionMatrix = renderer._activeRenderTarget.projectionMatrix.toArray(true);
      this.batchShader.uniforms.uSampler = renderer.bindTexture(payload.texture);
      renderer.state.setBlendMode(payload.blendMode);

      gl.bindBuffer(gl.ARRAY_BUFFER, vbo.buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, payload.vertexData);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo.buffer);
      gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, payload.indexData);

      gl.drawElements(gl.TRIANGLES, payload.indexCount, gl.UNSIGNED_SHORT, 0);
    });
  };

  MeshRenderer.prototype.stop = function stop() {
    this.flush();
  };

  MeshRenderer.prototype.destroy = function destroy() {
    if (this._batchVaos) {
      for (let i = 0; i < this._batchVaos.length; i++) {
        this._batchVaos[i].destroy();
        this._batchVbos[i].destroy();
        this._batchIbos[i].destroy();
      }
      this._batchVaos = null;
      this._batchVbos = null;
      this._batchIbos = null;
    }
    if (this.batchShader) {
      this.batchShader.destroy();
      this.batchShader = null;
    }
    origDestroy.call(this);
  };

  MeshRenderer.prototype._ringBatchPatched = true;
  return true;
}

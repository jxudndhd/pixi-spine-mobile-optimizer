/**
 * GPU Mesh Memory Leak Patch & WebGL Context Recovery Guard for PixiJS v4
 *
 * Addresses two critical mobile stability issues:
 *  1. `PIXI.mesh.Mesh.prototype.destroy()` in PixiJS v4 can leave per-context
 *     WebGL VBO/IBO/VAO handles allocated inside `_glDatas` when Spine meshes
 *     are repeatedly created and discarded across scenes.
 *  2. Switching apps on Android WebView triggers `webglcontextlost` /
 *     `webglcontextrestored`, leaving stale `_glTextures` caches that render
 *     black frames unless explicitly invalidated and re-uploaded.
 */

export function destroyMeshGLResources(mesh) {
  if (!mesh || !mesh._glDatas) return 0;
  let freed = 0;
  for (const id in mesh._glDatas) {
    const data = mesh._glDatas[id];
    if (!data) continue;
    if (data.vao && typeof data.vao.destroy === 'function') data.vao.destroy();
    if (data.vertexBuffer && typeof data.vertexBuffer.destroy === 'function') data.vertexBuffer.destroy();
    if (data.uvBuffer && typeof data.uvBuffer.destroy === 'function') data.uvBuffer.destroy();
    if (data.indexBuffer && typeof data.indexBuffer.destroy === 'function') data.indexBuffer.destroy();
    freed++;
  }
  mesh._glDatas = {};
  return freed;
}

/**
 * Patch `PIXI.mesh.Mesh.prototype.destroy` so GL buffers are always released.
 */
export function installMeshGLDestroyPatch(PIXI) {
  const Mesh = PIXI?.mesh?.Mesh;
  if (!Mesh || Mesh.prototype._glDestroyPatched) return false;

  const origDestroy = Mesh.prototype.destroy;
  Mesh.prototype.destroy = function destroy(options) {
    destroyMeshGLResources(this);
    origDestroy.call(this, options);
  };
  Mesh.prototype._glDestroyPatched = true;
  return true;
}

/**
 * Attach `webglcontextlost` & `webglcontextrestored` handlers to a canvas
 * and automatically invalidate & re-upload all PixiJS BaseTextures on restore.
 */
export function attachWebGLContextRecovery(canvas, PIXI, hooks = {}) {
  if (!canvas || canvas._webglRecoveryAttached) return () => {};

  const onLost = (event) => {
    event.preventDefault();
    if (typeof hooks.onContextLost === 'function') hooks.onContextLost(event);
  };

  const onRestored = (event) => {
    let reuploaded = 0;
    const cache = PIXI?.utils?.BaseTextureCache;
    if (cache) {
      for (const key in cache) {
        const bt = cache[key];
        if (bt && bt._glTextures) {
          bt._glTextures = {};
          if (typeof bt.update === 'function') bt.update();
          reuploaded++;
        }
      }
    }
    if (typeof hooks.onContextRestored === 'function') {
      hooks.onContextRestored({ event, reuploaded });
    }
  };

  canvas.addEventListener('webglcontextlost', onLost, false);
  canvas.addEventListener('webglcontextrestored', onRestored, false);
  canvas._webglRecoveryAttached = true;

  return () => {
    canvas.removeEventListener('webglcontextlost', onLost, false);
    canvas.removeEventListener('webglcontextrestored', onRestored, false);
    canvas._webglRecoveryAttached = false;
  };
}

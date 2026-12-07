export {
  BATCH_VERTEX_SHADER,
  BATCH_FRAGMENT_SHADER,
  packTintAlphaABGR,
  MeshBatchBuffer,
  installMeshBatchRenderer,
} from './mesh-batch-renderer.js';

export {
  ActiveSkeletonPruner,
  installSpineActivePruner,
} from './spine-active-pruner.js';

export { HardwareScissorMaskManager } from './hardware-scissor-mask.js';

export {
  destroyMeshGLResources,
  installMeshGLDestroyPatch,
  attachWebGLContextRecovery,
} from './webgl-leak-guard.js';

import { installMeshBatchRenderer } from './mesh-batch-renderer.js';
import { installSpineActivePruner } from './spine-active-pruner.js';
import { installMeshGLDestroyPatch } from './webgl-leak-guard.js';

/**
 * Convenience helper to install all PixiJS v4 + Spine runtime patches at once.
 */
export function installAllOptimizations(PIXI, options = {}) {
  return {
    meshBatchRenderer: installMeshBatchRenderer(PIXI, options.batch),
    spineActivePruner: installSpineActivePruner(PIXI, options.pruner),
    meshGLDestroyPatch: installMeshGLDestroyPatch(PIXI),
  };
}

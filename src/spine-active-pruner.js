/**
 * Active-Slot / Bone / Constraint Pruning Engine for Spine 3.8+ Skeletons
 *
 * Complex 2D characters (900+ bones, 1,500+ slots across multiple outfits/poses)
 * typically only display 10%-20% of their slots on any given frame. Standard
 * `updateWorldTransform()` recomputes EVERY bone, IK, Transform, and Path
 * constraint every frame — burning mobile CPU cycles on invisible parts.
 *
 * This optimizer:
 *  1. Collects only currently visible (active) slots.
 *  2. Checks an O(activeSlots) zero-allocation cache (`Int16Array` + attachment identity)
 *     so steady-state frames skip recomputing the dependency graph completely.
 *  3. On visibility change, marks active bones (from slot bone + mesh weights)
 *     and walks parent chains + transitive fixed-point closure across IK,
 *     Transform, and Path constraints into a reusable `Uint8Array` bitmask.
 *  4. Skips world-transform updates for every inactive bone and constraint.
 */

export class ActiveSkeletonPruner {
  constructor(options = {}) {
    this.minBoneThreshold = options.minBoneThreshold ?? 64;
    this.cacheHits = 0;
    this.cacheRebuilds = 0;
  }

  /**
   * Prepare or reuse the active bone & constraint mask on `skeleton`.
   *
   * @param {object} skeleton - Spine Skeleton instance (bones, slots, ikConstraints, transformConstraints, pathConstraints)
   * @param {Int16Array|number[]} activeSlotIndices - Indices of visible slots for the current frame
   * @param {number} activeCount - Number of valid entries in activeSlotIndices
   * @returns {boolean} true if active pruning is enabled for this frame
   */
  prepareActiveCache(skeleton, activeSlotIndices, activeCount) {
    const bones = skeleton.bones;
    const boneCount = bones.length;

    if (boneCount <= this.minBoneThreshold) {
      skeleton._useActivePruning = false;
      return false;
    }

    const slots = skeleton.slots;
    let prevIds = skeleton._prevActiveSlotIds;
    let prevAtts = skeleton._prevActiveSlotAtts;

    // Fast path: check if exact same active slots & attachments as previous frame
    let same =
      !skeleton._activeCacheDirty &&
      prevIds != null &&
      skeleton._prevActiveSlotCount === activeCount;

    if (same) {
      for (let i = 0; i < activeCount; i++) {
        const sIdx = activeSlotIndices[i];
        if (prevIds[i] !== sIdx || prevAtts[i] !== slots[sIdx].attachment) {
          same = false;
          break;
        }
      }
    }

    if (same && skeleton._activePathConstraints && skeleton._activePathConstraints.length > 0) {
      const apc = skeleton._activePathConstraints;
      const apcAtts = skeleton._activePathAtts;
      for (let pi = 0, pn = apc.length; pi < pn; pi++) {
        if (apc[pi].target.attachment !== apcAtts[pi]) {
          same = false;
          break;
        }
      }
    }

    if (same) {
      skeleton._useActivePruning = true;
      this.cacheHits++;
      return true;
    }

    this.cacheRebuilds++;
    skeleton._activeCacheDirty = false;

    if (!prevIds || prevIds.length < slots.length) {
      prevIds = skeleton._prevActiveSlotIds = new Int16Array(slots.length);
      prevAtts = skeleton._prevActiveSlotAtts = new Array(slots.length);
    }
    skeleton._prevActiveSlotCount = activeCount;

    let mask = skeleton._activeBoneMask;
    if (!mask || mask.length !== boneCount) {
      mask = skeleton._activeBoneMask = new Uint8Array(boneCount);
    } else {
      mask.fill(0);
    }

    const markBone = (b) => {
      while (b != null) {
        const idx = b.data.index;
        if (mask[idx]) break;
        mask[idx] = 1;
        b = b.parent;
      }
    };

    // 1. Mark bones referenced directly by active slots and weighted mesh attachments
    for (let i = 0; i < activeCount; i++) {
      const sIdx = activeSlotIndices[i];
      const slot = slots[sIdx];
      const att = slot.attachment;
      prevIds[i] = sIdx;
      prevAtts[i] = att;
      if (!att) continue;

      if (att._uniqueBones) {
        const ub = att._uniqueBones;
        for (let k = 0, kn = ub.length; k < kn; k++) {
          const bi = ub[k];
          if (!mask[bi]) markBone(bones[bi]);
        }
      } else if (att.bones != null) {
        const ab = att.bones;
        for (let bvi = 0, bvn = ab.length; bvi < bvn; ) {
          const cnt = ab[bvi++];
          for (let k = 0; k < cnt; k++) {
            const bi = ab[bvi++];
            if (!mask[bi]) markBone(bones[bi]);
          }
        }
      } else {
        markBone(slot.bone);
      }
    }

    // 2. Always preserve any pinned bones (e.g., hitboxes, camera anchors, drag handles)
    const pinned = skeleton._pinnedBones;
    if (pinned) {
      for (let i = 0, n = pinned.length; i < n; i++) {
        const bi = pinned[i];
        if (!mask[bi]) markBone(bones[bi]);
      }
    }

    // 3. Transitive closure across IK, Transform, and Path constraints
    const ikConstraints = skeleton.ikConstraints || [];
    const transformConstraints = skeleton.transformConstraints || [];
    const pathConstraints = skeleton.pathConstraints || [];

    for (let i = 0, n = ikConstraints.length; i < n; i++) ikConstraints[i]._pruneActive = 0;
    for (let i = 0, n = transformConstraints.length; i < n; i++) transformConstraints[i]._pruneActive = 0;
    for (let i = 0, n = pathConstraints.length; i < n; i++) pathConstraints[i]._pruneActive = 0;

    const activePaths = [];
    const activePathAtts = [];

    let changed = true;
    while (changed) {
      changed = false;

      for (let i = 0, n = ikConstraints.length; i < n; i++) {
        const ik = ikConstraints[i];
        if (ik._pruneActive) continue;
        const cb = ik.bones;
        let hit = false;
        for (let k = 0, kn = cb.length; k < kn; k++) {
          if (mask[cb[k].data.index]) {
            hit = true;
            break;
          }
        }
        if (hit) {
          ik._pruneActive = 1;
          changed = true;
          for (let k = 0, kn = cb.length; k < kn; k++) markBone(cb[k]);
          if (ik.target) markBone(ik.target);
        }
      }

      for (let i = 0, n = transformConstraints.length; i < n; i++) {
        const tc = transformConstraints[i];
        if (tc._pruneActive) continue;
        const cb = tc.bones;
        let hit = false;
        for (let k = 0, kn = cb.length; k < kn; k++) {
          if (mask[cb[k].data.index]) {
            hit = true;
            break;
          }
        }
        if (hit) {
          tc._pruneActive = 1;
          changed = true;
          for (let k = 0, kn = cb.length; k < kn; k++) markBone(cb[k]);
          if (tc.target) markBone(tc.target);
        }
      }

      for (let i = 0, n = pathConstraints.length; i < n; i++) {
        const pc = pathConstraints[i];
        if (pc._pruneActive) continue;
        const cb = pc.bones;
        let hit = false;
        for (let k = 0, kn = cb.length; k < kn; k++) {
          if (mask[cb[k].data.index]) {
            hit = true;
            break;
          }
        }
        if (hit) {
          pc._pruneActive = 1;
          changed = true;
          activePaths.push(pc);
          activePathAtts.push(pc.target ? pc.target.attachment : null);
          for (let k = 0, kn = cb.length; k < kn; k++) markBone(cb[k]);
          if (pc.target && pc.target.bone) markBone(pc.target.bone);
        }
      }
    }

    skeleton._activePathConstraints = activePaths;
    skeleton._activePathAtts = activePathAtts;
    skeleton._useActivePruning = true;

    // Count active bones for telemetry
    let activeBoneCount = 0;
    for (let i = 0; i < boneCount; i++) activeBoneCount += mask[i];
    skeleton._activeBoneCount = activeBoneCount;

    return true;
  }

  /**
   * Run pruned world-transform update: updates ONLY active bones and active constraints.
   */
  updateWorldTransformPruned(skeleton) {
    const usePruning = skeleton._useActivePruning;
    const mask = skeleton._activeBoneMask;
    const updateCache = skeleton._updateCache || skeleton.bones;

    let updated = 0;
    for (let i = 0, n = updateCache.length; i < n; i++) {
      const item = updateCache[i];
      if (usePruning) {
        if (item.data && item.data.index !== undefined) {
          // Bone
          if (!mask[item.data.index]) continue;
        } else if (item._pruneActive === 0) {
          // Constraint
          continue;
        }
      }
      if (typeof item.update === 'function') {
        item.update();
      } else if (typeof item.updateWorldTransform === 'function') {
        item.updateWorldTransform();
      }
      updated++;
    }
    return updated;
  }
}

/**
 * Attach ActiveSkeletonPruner directly onto `PIXI.spine.core.Skeleton.prototype`.
 */
export function installSpineActivePruner(PIXI, options = {}) {
  const Skeleton = PIXI?.spine?.core?.Skeleton;
  if (!Skeleton || Skeleton.prototype._activePrunerPatched) return false;

  const pruner = new ActiveSkeletonPruner(options);
  const origUpdateWorldTransform = Skeleton.prototype.updateWorldTransform;

  Skeleton.prototype.prepareActiveCache = function (activeSlotIndices, activeCount) {
    return pruner.prepareActiveCache(this, activeSlotIndices, activeCount);
  };

  Skeleton.prototype.updateWorldTransform = function () {
    if (this._useActivePruning && this._activeBoneMask) {
      return pruner.updateWorldTransformPruned(this);
    }
    if (typeof origUpdateWorldTransform === 'function') {
      return origUpdateWorldTransform.call(this);
    }
    return 0;
  };

  Skeleton.prototype._pruner = pruner;
  Skeleton.prototype._activePrunerPatched = true;
  return true;
}

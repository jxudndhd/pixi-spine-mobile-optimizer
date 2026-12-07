/**
 * Hardware Scissor Mask Optimizer for PixiJS v4
 *
 * In PixiJS v4, assigning a `PIXI.Sprite` as `.mask` triggers a full-screen
 * offscreen Framebuffer Object (FBO) pass via `SpriteMaskFilter`, causing massive
 * GPU fill-rate & memory bandwidth overhead on mobile devices.
 *
 * When a mask texture is verified to be a 100% solid axis-aligned rectangle
 * (e.g. cut-in windows, picture-in-picture frames, HUD viewports), replacing the
 * Sprite mask with a `PIXI.Graphics` rectangle allows PixiJS v4's `MaskManager`
 * to take the hardware `gl.scissor()` fast path — zero FBO allocations and zero
 * extra shader passes.
 */

export class HardwareScissorMaskManager {
  /**
   * @param {Record<string, { x: number, y: number, w: number, h: number }>} rectMasks
   *   Map of mask asset names to verified 100%-solid rectangular bounds.
   */
  constructor(rectMasks = {}) {
    this.rectMasks = { ...rectMasks };
    this.stats = {
      scissorMasksApplied: 0,
      fboMasksFallback: 0,
    };
  }

  registerRectMask(name, rect) {
    this.rectMasks[name] = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  }

  /**
   * Inspect an ImageData / RGBA pixel buffer to verify whether a mask image is
   * a 100%-solid axis-aligned rectangle (and return its exact bounding box).
   * Returns `null` if the mask has rounded corners, alpha gradients, or holes.
   */
  static detectSolidRectangle(rgba, width, height, alphaThreshold = 250) {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let opaqueCount = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const a = rgba[(y * width + x) * 4 + 3];
        if (a >= alphaThreshold) {
          opaqueCount++;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        } else if (a > 5) {
          // Semi-transparent edge / feathering -> needs SpriteMaskFilter
          return null;
        }
      }
    }

    if (opaqueCount === 0) return null;
    const rectW = maxX - minX + 1;
    const rectH = maxY - minY + 1;
    if (opaqueCount !== rectW * rectH) return null;

    return { x: minX, y: minY, w: rectW, h: rectH };
  }

  /**
   * Apply a fast hardware scissor mask if `maskName` is registered as a solid rect;
   * otherwise fall back cleanly to the provided Sprite mask.
   */
  applyMask(PIXI, targetDisplayObject, maskName, fallbackSprite, parentContainer) {
    this.cleanupMask(targetDisplayObject);
    const rect = this.rectMasks[maskName];

    if (rect && PIXI?.Graphics) {
      const gfx = new PIXI.Graphics();
      gfx.beginFill(0xffffff, 1);
      gfx.drawRect(rect.x, rect.y, rect.w, rect.h);
      gfx.endFill();

      if (fallbackSprite) {
        gfx.position.copy(fallbackSprite.position);
        gfx.scale.copy(fallbackSprite.scale);
        gfx.pivot.copy(fallbackSprite.pivot);
      }

      if (parentContainer) parentContainer.addChild(gfx);
      targetDisplayObject.mask = gfx;
      targetDisplayObject._fastScissorMask = gfx;
      this.stats.scissorMasksApplied++;
      return { mode: 'scissor', mask: gfx };
    }

    targetDisplayObject.mask = fallbackSprite;
    this.stats.fboMasksFallback++;
    return { mode: 'fbo', mask: fallbackSprite };
  }

  cleanupMask(targetDisplayObject) {
    if (!targetDisplayObject) return;
    const gfx = targetDisplayObject._fastScissorMask;
    if (gfx) {
      if (targetDisplayObject.mask === gfx) targetDisplayObject.mask = null;
      if (gfx.parent) gfx.parent.removeChild(gfx);
      if (typeof gfx.destroy === 'function') gfx.destroy();
      targetDisplayObject._fastScissorMask = null;
    }
  }
}

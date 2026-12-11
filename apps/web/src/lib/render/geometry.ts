import { TRANSFORM_DEFAULTS, type Clip, type Timeline } from "@cutroom/engine";

export interface Size { readonly width: number; readonly height: number }

/**
 * The program monitor's canvas: the first visual asset with known
 * dimensions, else 1280×720. Shared by the preview and the render so both
 * frame the cut the same way.
 */
export function sequenceSize(timeline: Timeline): Size {
  const asset = Object.values(timeline.assets).find((candidate) => candidate.kind !== "audio" && candidate.width !== undefined && candidate.height !== undefined);
  return { width: asset?.width ?? 1280, height: asset?.height ?? 720 };
}

/** H.264 needs even dimensions, so both sides round down to even. */
export function outputSize(sequence: Size, scale: 1 | 0.5): Size {
  const even = (value: number) => Math.max(2, Math.floor((value * scale) / 2) * 2);
  return { width: even(sequence.width), height: even(sequence.height) };
}

/** `object-fit: contain`: the largest size with the source's aspect ratio that fits the box. */
export function containSize(srcW: number, srcH: number, boxW: number, boxH: number): Size {
  const scale = Math.min(boxW / srcW, boxH / srcH);
  return { width: srcW * scale, height: srcH * scale };
}

/**
 * The 2D matrix [a, b, c, d, e, f] that draws a layer box centred at the
 * origin into canvas pixels. It matches the preview's CSS
 * `translate(x, y) rotate(r) scale(sx, sy)` around the canvas centre.
 */
export function layerMatrix(clip: Clip, canvas: Size): readonly [number, number, number, number, number, number] {
  const x = clip.x ?? TRANSFORM_DEFAULTS.x;
  const y = clip.y ?? TRANSFORM_DEFAULTS.y;
  const scaleX = clip.scaleX ?? TRANSFORM_DEFAULTS.scaleX;
  const scaleY = clip.scaleY ?? TRANSFORM_DEFAULTS.scaleY;
  const radians = ((clip.rotation ?? TRANSFORM_DEFAULTS.rotation) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [cos * scaleX, sin * scaleX, 0 - sin * scaleY, cos * scaleY, canvas.width / 2 + x, canvas.height / 2 + y];
}

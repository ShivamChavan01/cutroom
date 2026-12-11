import { describe, expect, it } from "vitest";
import { emptyTimeline, makeClip, putAsset, type Asset, type Clip } from "@cutroom/engine";
import { containSize, layerMatrix, outputSize, sequenceSize } from "./geometry";

const asset = (id: string, kind: Asset["kind"], size?: { width: number; height: number }): Asset =>
  ({ id, kind, duration: 1000, ...(size ?? {}) });

const clip = (fields: Partial<Clip> = {}): Clip =>
  ({ ...makeClip({ id: "c", trackId: "v1", assetId: "a", start: 0, inPoint: 0, duration: 1000, volume: 1 }), ...fields });

const apply = (m: readonly number[], x: number, y: number) => [m[0]! * x + m[2]! * y + m[4]!, m[1]! * x + m[3]! * y + m[5]!];

describe("render geometry", () => {
  it("sequenceSize uses the first visual asset with dimensions, else 1280×720", () => {
    let timeline = emptyTimeline("t");
    timeline = putAsset(timeline, asset("sound", "audio"));
    timeline = putAsset(timeline, asset("film", "video", { width: 1920, height: 1080 }));
    timeline = putAsset(timeline, asset("still", "image", { width: 640, height: 480 }));
    expect(sequenceSize(timeline)).toEqual({ width: 1920, height: 1080 });
    expect(sequenceSize(putAsset(emptyTimeline("t"), asset("sound", "audio")))).toEqual({ width: 1280, height: 720 });
  });

  it("outputSize rounds down to even", () => {
    expect(outputSize({ width: 1080, height: 1349 }, 1)).toEqual({ width: 1080, height: 1348 });
    expect(outputSize({ width: 1920, height: 1080 }, 0.5)).toEqual({ width: 960, height: 540 });
    expect(outputSize({ width: 961, height: 541 }, 0.5)).toEqual({ width: 480, height: 270 });
  });

  it("containSize letterboxes and pillarboxes", () => {
    expect(containSize(1920, 1080, 1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(containSize(1080, 1920, 1280, 720)).toEqual({ width: 405, height: 720 });
  });

  it("layerMatrix matches the CSS transform order", () => {
    const canvas = { width: 1280, height: 720 };
    expect(layerMatrix(clip(), canvas)).toEqual([1, 0, 0, 1, 640, 360]);
    const moved = layerMatrix(clip({ x: 100, y: -50 }), canvas);
    expect([moved[4], moved[5]]).toEqual([740, 310]);
    const turned = layerMatrix(clip({ rotation: 90, scaleX: 2, scaleY: 1 }), canvas);
    expect(turned[0]).toBeCloseTo(0); expect(turned[1]).toBeCloseTo(2);
    expect(turned[2]).toBeCloseTo(-1); expect(turned[3]).toBeCloseTo(0);
    const [px, py] = apply(turned, 10, 0);
    expect(px).toBeCloseTo(640); expect(py).toBeCloseTo(380);
  });
});

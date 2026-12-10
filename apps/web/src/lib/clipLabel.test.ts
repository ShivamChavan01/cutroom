import { describe, expect, it } from "vitest";
import { emptyTimeline, makeClip, putAsset, type Timeline } from "@cutroom/engine";
import { clipLabel, clipPairLabels, readableMessage } from "./clipLabel";

function withClip(t: Timeline, id: string, assetId: string, name?: string, start = 0): Timeline {
  const asset = { id: assetId, kind: "video" as const, duration: 10_000, ...(name === undefined ? {} : { name }) };
  const clips = { ...t.clips, [id]: makeClip({ id, trackId: "v1", assetId, start, inPoint: 0, duration: 3_000, volume: 1 }) };
  return { ...putAsset(t, asset), clips };
}

describe("clipLabel", () => {
  const base = withClip(emptyTimeline(), "clip-41324470", "sha-dragon", "dragon.mp4");
  it("uses the media file name", () => expect(clipLabel("clip-41324470", base)).toBe("dragon.mp4"));
  it("falls back to the id without a name", () => {
    expect(clipLabel("c1", withClip(emptyTimeline(), "c1", "sha-x"))).toBe("c1");
    expect(clipLabel("c1", withClip(emptyTimeline(), "c1", "sha-x", "  "))).toBe("c1");
  });
  it("falls back to the id for an unknown clip", () => expect(clipLabel("nope", base)).toBe("nope"));
  it("looks through each timeline in order", () => {
    const other = withClip(emptyTimeline(), "clip-35ab3795", "sha-sunset", "sunset.mp4");
    expect(clipLabel("clip-35ab3795", base, other)).toBe("sunset.mp4");
  });
  it("does not resolve inherited properties", () => expect(clipLabel("toString", base)).toBe("toString"));
});

describe("clipPairLabels", () => {
  it("names two different files plainly", () => {
    let t = withClip(emptyTimeline(), "a", "sha-1", "dragon.mp4");
    t = withClip(t, "b", "sha-2", "sunset.mp4", 6_000);
    expect(clipPairLabels("a", "b", t)).toEqual(["dragon.mp4", "sunset.mp4"]);
  });
  it("adds ids when both clips share a name", () => {
    let t = withClip(emptyTimeline(), "a", "sha-1", "take.mp4");
    t = withClip(t, "b", "sha-1", "take.mp4", 6_000);
    expect(clipPairLabels("a", "b", t)).toEqual(["take.mp4 (a)", "take.mp4 (b)"]);
  });
});

describe("readableMessage", () => {
  let t = withClip(emptyTimeline(), "clip-35ab3795", "sha-sunset", "sunset.mp4", 6_000);
  t = withClip(t, "clip-41324470", "sha-dragon", "dragon.mp4", 6_000);
  it("names both clips in an overlap", () => {
    expect(readableMessage({ clipIds: ["clip-35ab3795", "clip-41324470"], message: "clip-35ab3795 and clip-41324470 overlap by 3000ms on track v1" }, t))
      .toBe("sunset.mp4 and dragon.mp4 overlap by 3000ms on track v1");
  });
  it("names unused media by file", () => {
    expect(readableMessage({ clipIds: [], message: "asset sha-dragon is not referenced by any clip" }, t))
      .toBe("asset dragon.mp4 is not referenced by any clip");
  });
  it("leaves ids it cannot name, and never splits a longer id", () => {
    let u = withClip(emptyTimeline(), "c1", "sha-a", "a.mp4");
    u = withClip(u, "c10", "sha-b");
    expect(readableMessage({ clipIds: ["c1", "c10"], message: "c1 and c10 overlap" }, u)).toBe("a.mp4 and c10 overlap");
  });
});

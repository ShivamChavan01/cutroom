import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyTimeline, makeClip, putAsset, type Asset, type Clip, type Timeline } from "@cutroom/engine";
import { useEditingCopies } from "../media/editingCopy";
import { openSources } from "./sources";

interface FakeMedia { video?: { decodable: boolean }; audio?: { decodable: boolean; buffers?: FakeBuffer[] } }
interface FakeBuffer { timestamp: number; sampleRate: number; data: Float32Array }

const fixture = vi.hoisted(() => ({
  media: new Map<Blob, FakeMedia>(),
  disposed: [] as Blob[],
  timestampsSeen: [] as number[][],
}));

vi.mock("mediabunny", () => {
  class BlobSource { constructor(readonly blob: Blob) {} }
  class Input {
    private readonly blob: Blob;
    constructor(options: { source: BlobSource }) { this.blob = options.source.blob; }
    private media() { return fixture.media.get(this.blob) ?? {}; }
    async getPrimaryVideoTrack() { const v = this.media().video; return v ? { canDecode: async () => v.decodable, kind: "video", blob: this.blob } : null; }
    async getPrimaryAudioTrack() { const a = this.media().audio; return a ? { canDecode: async () => a.decodable, kind: "audio", blob: this.blob } : null; }
    dispose() { fixture.disposed.push(this.blob); }
  }
  class VideoSampleSink {
    async *samplesAtTimestamps(timestamps: Iterable<number>) {
      const list = [...timestamps];
      fixture.timestampsSeen.push(list);
      for (const t of list) yield { timestamp: t, close: vi.fn() };
    }
  }
  class AudioBufferSink {
    constructor(private readonly track: { blob: Blob }) {}
    async *buffers() {
      for (const b of fixture.media.get(this.track.blob)?.audio?.buffers ?? []) {
        yield { timestamp: b.timestamp, duration: b.data.length / b.sampleRate,
          buffer: { sampleRate: b.sampleRate, numberOfChannels: 1, length: b.data.length, getChannelData: () => b.data } };
      }
    }
  }
  return { ALL_FORMATS: [], BlobSource, Input, VideoSampleSink, AudioBufferSink };
});

const asset = (id: string, kind: Asset["kind"]): Asset => ({ id, kind, duration: 10_000, name: `${id}.media`, width: 1280, height: 720 });
const clip = (id: string, trackId: string, assetId: string, start: number, extra: Partial<Clip> = {}): Clip =>
  ({ ...makeClip({ id, trackId, assetId, start, inPoint: 0, duration: 1000, volume: 1 }), ...extra });
const none = { hiddenTrackIds: [], mutedTrackIds: [] };

function timelineOf(assets: Asset[], clips: Clip[]): Timeline {
  let timeline: Timeline = { ...emptyTimeline("t"), fps: 30 };
  for (const a of assets) timeline = putAsset(timeline, a);
  return { ...timeline, clips: Object.fromEntries(clips.map((c) => [c.id, c])) };
}

function blobFor(media: FakeMedia): Blob {
  const blob = new Blob(["x"]);
  fixture.media.set(blob, media);
  return blob;
}

beforeEach(() => {
  fixture.media.clear();
  fixture.disposed.length = 0;
  fixture.timestampsSeen.length = 0;
  useEditingCopies.setState(new Map(), true);
});
afterEach(() => vi.unstubAllGlobals());

describe("openSources", () => {
  it("preflight names every missing and undecodable asset", async () => {
    const broken = blobFor({ video: { decodable: false } });
    const fine = blobFor({ video: { decodable: true } });
    const timeline = timelineOf([asset("gone", "video"), asset("broken", "video"), asset("fine", "video")],
      [clip("c1", "v1", "gone", 0), clip("c2", "v1", "broken", 1000), clip("c3", "v1", "fine", 2000)]);
    const load = vi.fn(async (id: string) => ({ gone: null, broken, fine })[id] ?? null);
    const result = await openSources(timeline, none, load);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      { kind: "missing", assetId: "gone", name: "gone.media" },
      { kind: "undecodable", assetId: "broken", name: "broken.media" },
    ]);
    expect(fixture.disposed).toEqual(expect.arrayContaining([broken, fine]));
  });

  it("falls back to the editing copy when the original cannot be decoded", async () => {
    const original = blobFor({ video: { decodable: false } });
    const copy = blobFor({ video: { decodable: true } });
    useEditingCopies.setState(new Map([["film", { original: "blob:o", url: "blob:copy" }]]), true);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: url === "blob:copy", blob: async () => copy })));
    const timeline = timelineOf([asset("film", "video")], [clip("c1", "v1", "film", 0)]);
    const result = await openSources(timeline, none, async () => original);
    expect(result.ok).toBe(true);
    expect(fixture.disposed).toContain(original);
  });

  it("video without an audio track is silent, not a problem", async () => {
    const silent = blobFor({ video: { decodable: true } });
    const timeline = timelineOf([asset("film", "video")], [clip("c1", "v1", "film", 0)]);
    const result = await openSources(timeline, none, async () => silent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const input = result.sources.audio(timeline.clips.c1!, 1);
    const [left] = input.read(480);
    expect(left.every((sample) => sample === 0)).toBe(true);
  });

  it("assets used only by hidden tracks are not loaded", async () => {
    const fine = blobFor({ video: { decodable: true } });
    const timeline = timelineOf([asset("shown", "video"), asset("secret", "video")],
      [clip("c1", "v1", "shown", 0), clip("c2", "v2", "secret", 0)]);
    const withV2 = { ...timeline, tracks: [...timeline.tracks, { id: "v2", kind: "video" as const, name: "V2", muted: false }] };
    const load = vi.fn(async (_assetId: string) => fine);
    const result = await openSources(withV2, { hiddenTrackIds: ["v2"], mutedTrackIds: [] }, load);
    expect(result.ok).toBe(true);
    expect(load.mock.calls.map((call) => call[0])).toEqual(["shown"]);
  });

  it("audio reader skips pre-roll before inPoint", async () => {
    const ramp = new Float32Array(4800).map((_, i) => i / 4800);
    const sound = blobFor({ audio: { decodable: true, buffers: [{ timestamp: 0.98, sampleRate: 48_000, data: ramp }] } });
    const timeline = timelineOf([asset("bed", "audio")], [clip("c1", "a1", "bed", 0, { inPoint: 1000, outPoint: 2000 })]);
    const result = await openSources(timeline, none, async () => sound);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const input = result.sources.audio(timeline.clips.c1!, 1);
    expect(input.startFrame).toBe(0);
    expect(input.frames).toBe(48_000);
    await input.fill?.(2);
    const [left] = input.read(2);
    expect(left[0]).toBeCloseTo(960 / 4800, 6);
    expect(left[1]).toBeCloseTo(961 / 4800, 6);
  });

  it("asks the decoder for every frame time of a clip at once, then steps through them", async () => {
    const film = blobFor({ video: { decodable: true } });
    const timeline = timelineOf([asset("film", "video")], [clip("c1", "v1", "film", 0, { inPoint: 500, duration: 100, outPoint: 600 })]);
    const result = await openSources(timeline, none, async () => film);
    if (!result.ok) throw new Error("expected sources");
    const frames = result.sources.frames(timeline.clips.c1!);
    const first = await frames.at(500);
    expect(fixture.timestampsSeen[0]).toHaveLength(3);
    expect(fixture.timestampsSeen[0]![0]).toBeCloseTo(0.5);
    expect(fixture.timestampsSeen[0]![2]).toBeCloseTo(0.5 + 2 / 30);
    expect(first?.kind).toBe("sample");
    const third = await frames.at(500 + 2000 / 30);
    expect(third?.kind === "sample" && third.sample.timestamp).toBeCloseTo(0.5 + 2 / 30);
    frames.close();
  });
});

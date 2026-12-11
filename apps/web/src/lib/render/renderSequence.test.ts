import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyTimeline, makeClip, putAsset, type Asset, type Clip, type Timeline } from "@cutroom/engine";
import { chooseCodecs, renderSequence, type RenderOptions } from "./renderSequence";
import type { ClipFrames, LayerImage, RenderSources } from "./sources";
import type { MixInput } from "./audio";

const m = vi.hoisted(() => ({
  log: [] as string[],
  videoAdds: [] as number[],
  audioAdds: [] as { frames: number; timestamp: number }[],
  audioCursorAtVideoAdd: [] as { video: number; audioEnd: number }[],
  output: { start: vi.fn(), finalize: vi.fn(), cancel: vi.fn() },
  videoCodec: vi.fn(),
  audioCodec: vi.fn(),
}));

vi.mock("mediabunny", () => {
  class Output {
    start = m.output.start; finalize = m.output.finalize; cancel = m.output.cancel;
    constructor(readonly options: { target: unknown }) {}
    addVideoTrack() {} addAudioTrack() {}
  }
  class CanvasSource {
    async add(timestamp: number) {
      m.videoAdds.push(timestamp);
      const last = m.audioAdds.at(-1);
      m.audioCursorAtVideoAdd.push({ video: timestamp, audioEnd: last ? last.timestamp + last.frames / 48_000 : 0 });
    }
  }
  class AudioSampleSource {
    async add(sample: { init: { data: Float32Array; timestamp: number } }) {
      m.audioAdds.push({ frames: sample.init.data.length / 2, timestamp: sample.init.timestamp });
    }
  }
  class AudioSample { constructor(readonly init: { data: Float32Array; timestamp: number }) {} close() {} }
  class BufferTarget { buffer = new ArrayBuffer(8); }
  class StreamTarget { constructor(readonly stream: WritableStream) {} }
  return {
    Output, CanvasSource, AudioSampleSource, AudioSample, BufferTarget, StreamTarget,
    Mp4OutputFormat: class {}, QUALITY_HIGH: "high",
    getFirstEncodableVideoCodec: m.videoCodec, getFirstEncodableAudioCodec: m.audioCodec,
  };
});

class FakeContext {
  fillStyle = "";
  setTransform(...args: number[]) { m.log.push(`setTransform ${args.map((n) => Math.round(n * 100) / 100).join(",")}`); }
  fillRect() { m.log.push("fillRect"); }
  drawImage(_image: unknown, x: number, y: number, w: number, h: number) { m.log.push(`drawImage ${x},${y},${w},${h}`); }
}
vi.stubGlobal("OffscreenCanvas", class { constructor(readonly width: number, readonly height: number) {} getContext() { return new FakeContext(); } });

const asset = (id: string, kind: Asset["kind"], width = 1280, height = 720): Asset => ({ id, kind, duration: 60_000, width, height });

function timeline(clips: Clip[], tracks?: Timeline["tracks"]): Timeline {
  let t: Timeline = { ...emptyTimeline("t"), fps: 30 };
  if (tracks) t = { ...t, tracks };
  for (const a of [asset("film", "video"), asset("still", "image", 640, 360)]) t = putAsset(t, a);
  return { ...t, clips: Object.fromEntries(clips.map((c) => [c.id, c])) };
}
const clip = (id: string, trackId: string, assetId: string, start: number, duration: number, extra: Partial<Clip> = {}): Clip =>
  ({ ...makeClip({ id, trackId, assetId, start, inPoint: 0, duration, volume: 1 }), ...extra });

function fakeSample(label: string) {
  return { displayWidth: 1280, displayHeight: 720, close: vi.fn(), draw: (_c: unknown, x: number, y: number, w: number, h: number) => m.log.push(`draw ${label} ${x},${y},${w},${h}`) };
}

function fakeSources(overrides: Partial<{ frames: (clip: Clip) => ClipFrames }> = {}) {
  const dispose = vi.fn();
  const samples = new Map<string, ReturnType<typeof fakeSample>>();
  const sources: RenderSources = {
    frames: overrides.frames ?? ((c) => {
      const sample = fakeSample(c.id);
      samples.set(c.id, sample);
      return { at: async () => ({ kind: "sample", sample } as unknown as LayerImage), close: () => sample.close() };
    }),
    audio: (c, gain): MixInput => ({ startFrame: Math.round(c.start * 48), frames: Math.round(c.duration * 48), gain, read: (n) => [new Float32Array(n), new Float32Array(n)] }),
    dispose,
  };
  return { sources, dispose, samples };
}

function options(t: Timeline, sources: RenderSources, signal = new AbortController().signal): RenderOptions {
  return { timeline: t, view: { hiddenTrackIds: [], mutedTrackIds: [] }, scale: 1, signal, onProgress: vi.fn(), sources };
}
const codecs = { video: "avc" as const, audio: "aac" as const };

beforeEach(() => {
  m.log.length = 0; m.videoAdds.length = 0; m.audioAdds.length = 0; m.audioCursorAtVideoAdd.length = 0;
  m.output.start.mockReset().mockResolvedValue(undefined);
  m.output.finalize.mockReset().mockResolvedValue(undefined);
  m.output.cancel.mockReset().mockResolvedValue(undefined);
});

describe("renderSequence", () => {
  const twoAndAHalf = () => timeline([clip("a", "v1", "film", 0, 2500)]);

  it("renders frameCount frames with exact timestamps", async () => {
    await renderSequence(options(twoAndAHalf(), fakeSources().sources), { kind: "memory" }, codecs);
    expect(m.videoAdds).toHaveLength(75);
    expect(m.videoAdds.at(-1)).toBeCloseTo(74 / 30);
  });

  it("audio covers exactly the video length", async () => {
    await renderSequence(options(twoAndAHalf(), fakeSources().sources), { kind: "memory" }, codecs);
    expect(m.audioAdds.reduce((sum, add) => sum + add.frames, 0)).toBe(120_000);
  });

  it("audio never runs more than 1 s ahead of video", async () => {
    await renderSequence(options(twoAndAHalf(), fakeSources().sources), { kind: "memory" }, codecs);
    for (const { video, audioEnd } of m.audioCursorAtVideoAdd) expect(audioEnd - video).toBeLessThanOrEqual(1 + 1e-9);
  });

  it("draws layers bottom to top with layerMatrix", async () => {
    const tracks: Timeline["tracks"] = [
      { id: "v1", kind: "video", name: "V1", muted: false },
      { id: "v2", kind: "video", name: "V2", muted: false },
    ];
    const t = timeline([clip("base", "v1", "film", 0, 34), clip("top", "v2", "film", 0, 34, { x: 100, scaleX: 0.5, scaleY: 0.5 })], tracks);
    await renderSequence(options(t, fakeSources().sources), { kind: "memory" }, codecs);
    const nextFrame = m.log.findIndex((line, i) => i > 0 && line === "setTransform 1,0,0,1,0,0");
    const frame = m.log.slice(0, nextFrame === -1 ? undefined : nextFrame);
    expect(frame).toEqual([
      "setTransform 1,0,0,1,0,0", "fillRect",
      "setTransform 1,0,0,1,640,360", "draw base -640,-360,1280,720",
      "setTransform 0.5,0,0,0.5,740,360", "draw top -640,-360,1280,720",
    ]);
  });

  it("scales the whole frame for half size", async () => {
    const opts = { ...options(timeline([clip("a", "v1", "film", 0, 34)]), fakeSources().sources), scale: 0.5 as const };
    await renderSequence(opts, { kind: "memory" }, codecs);
    expect(m.log).toContain("setTransform 0.5,0,0,0.5,320,180");
  });

  it("holds the last frame when the source runs out", async () => {
    const sample = fakeSample("held");
    const at = vi.fn(async () => ({ kind: "sample", sample } as unknown as LayerImage));
    const { sources } = fakeSources({ frames: () => ({ at, close: () => sample.close() }) });
    await renderSequence(options(twoAndAHalf(), sources), { kind: "memory" }, codecs);
    expect(m.log.filter((line) => line.startsWith("draw held"))).toHaveLength(75);
    expect(sample.close).toHaveBeenCalledOnce();
  });

  it("cancel aborts the writable and disposes inputs", async () => {
    const controller = new AbortController();
    const writable = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
    const { sources, dispose } = fakeSources();
    const opts = { ...options(twoAndAHalf(), sources, controller.signal), onProgress: ({ frame }: { frame: number }) => { if (frame === 10) controller.abort(); } };
    await expect(renderSequence(opts, { kind: "file", writable: writable as unknown as FileSystemWritableFileStream }, codecs)).rejects.toMatchObject({ name: "AbortError" });
    expect(m.output.cancel).toHaveBeenCalledOnce();
    expect(writable.abort).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(writable.close).not.toHaveBeenCalled();
    expect(m.output.finalize).not.toHaveBeenCalled();
  });

  it("closes the file and disposes inputs after a complete render", async () => {
    const writable = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
    const { sources, dispose } = fakeSources();
    const result = await renderSequence(options(twoAndAHalf(), sources), { kind: "file", writable: writable as unknown as FileSystemWritableFileStream }, codecs);
    expect(result.blob).toBeUndefined();
    expect(m.output.finalize).toHaveBeenCalledOnce();
    expect(writable.close).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("returns an MP4 blob in memory mode", async () => {
    const result = await renderSequence(options(twoAndAHalf(), fakeSources().sources), { kind: "memory" }, codecs);
    expect(result.blob?.type).toBe("video/mp4");
  });
});

describe("chooseCodecs", () => {
  it("chooseCodecs prefers avc+aac, falls back to opus, errors with exact copy when none", async () => {
    m.videoCodec.mockResolvedValue("avc"); m.audioCodec.mockResolvedValue("aac");
    expect(await chooseCodecs({ width: 1280, height: 720 })).toEqual({ video: "avc", audio: "aac" });
    expect(m.videoCodec.mock.calls[0]![0]).toEqual(["avc", "hevc", "vp9", "av1"]);
    expect(m.audioCodec.mock.calls[0]![0]).toEqual(["aac", "opus"]);
    m.audioCodec.mockResolvedValue("opus");
    expect(await chooseCodecs({ width: 1280, height: 720 })).toEqual({ video: "avc", audio: "opus" });
    m.videoCodec.mockResolvedValue(null);
    expect(await chooseCodecs({ width: 1280, height: 720 })).toEqual({ error: "This browser cannot encode video. Use a recent Chrome or Edge." });
    m.videoCodec.mockResolvedValue("avc"); m.audioCodec.mockResolvedValue(null);
    expect(await chooseCodecs({ width: 1280, height: 720 })).toEqual({ error: "This browser cannot encode audio for MP4." });
  });
});

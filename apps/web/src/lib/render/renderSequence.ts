import {
  AudioSample, AudioSampleSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, QUALITY_HIGH, StreamTarget,
  getFirstEncodableAudioCodec, getFirstEncodableVideoCodec, type AudioCodec, type VideoCodec,
} from "mediabunny";
import { timelineDuration, type Timeline } from "@cutroom/engine";
import { MIX_RATE, mixWindow, prepareWindow } from "./audio";
import { containSize, layerMatrix, outputSize, sequenceSize, type Size } from "./geometry";
import { audibleClips, frameCount, frameTimeMs, visualLayersAt, type ViewFilter } from "./plan";
import type { ClipFrames, LayerImage, RenderSources } from "./sources";

export interface RenderOptions {
  readonly timeline: Timeline;
  readonly view: ViewFilter;
  readonly scale: 1 | 0.5;
  readonly signal: AbortSignal;
  onProgress(progress: { frame: number; frames: number }): void;
  readonly sources: RenderSources;
}

export type RenderTarget = { kind: "file"; writable: FileSystemWritableFileStream } | { kind: "memory" };

export const NO_VIDEO_ENCODER = "This browser cannot encode video. Use a recent Chrome or Edge.";
export const NO_AUDIO_ENCODER = "This browser cannot encode audio for MP4.";

/** H.264 + AAC when the browser can, else the next codec MP4 can hold. */
export async function chooseCodecs(size: Size): Promise<{ video: VideoCodec; audio: AudioCodec } | { error: string }> {
  const video = await getFirstEncodableVideoCodec(["avc", "hevc", "vp9", "av1"], { width: size.width, height: size.height });
  if (video === null) return { error: NO_VIDEO_ENCODER };
  const audio = await getFirstEncodableAudioCodec(["aac", "opus"], { numberOfChannels: 2, sampleRate: MIX_RATE });
  if (audio === null) return { error: NO_AUDIO_ENCODER };
  return { video, audio };
}

/** 100 ms mix windows; audio is kept at most one second ahead of video so the muxer can interleave. */
const AUDIO_WINDOW = 4_800;

function drawLayer(context: OffscreenCanvasRenderingContext2D, image: LayerImage, sequence: Size): void {
  const sourceWidth = image.kind === "sample" ? image.sample.displayWidth : image.bitmap.width;
  const sourceHeight = image.kind === "sample" ? image.sample.displayHeight : image.bitmap.height;
  const box = containSize(sourceWidth, sourceHeight, sequence.width, sequence.height);
  if (image.kind === "sample") image.sample.draw(context, -box.width / 2, -box.height / 2, box.width, box.height);
  else context.drawImage(image.bitmap, -box.width / 2, -box.height / 2, box.width, box.height);
}

/**
 * Renders the cut frame by frame into an MP4: each frame is the program
 * monitor's composite at that time, and the audio is the preview's mix.
 */
export async function renderSequence(options: RenderOptions, target: RenderTarget, codecs: { video: VideoCodec; audio: AudioCodec }): Promise<{ blob?: Blob }> {
  const { timeline, view, sources, signal } = options;
  const fps = timeline.fps ?? 30;
  const sequence = sequenceSize(timeline);
  const size = outputSize(sequence, options.scale);
  const scale = size.width / sequence.width;
  const canvas = new OffscreenCanvas(size.width, size.height);
  const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;

  const outputTarget = target.kind === "file"
    ? new StreamTarget(new WritableStream({ write: (chunk) => target.writable.write(chunk) }), { chunked: true })
    : new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target: outputTarget });
  const videoSource = new CanvasSource(canvas, { codec: codecs.video, quality: QUALITY_HIGH, keyFrameInterval: 2 });
  const audioSource = new AudioSampleSource({ codec: codecs.audio, quality: QUALITY_HIGH });
  output.addVideoTrack(videoSource, { frameRate: fps });
  output.addAudioTrack(audioSource);

  const frames = frameCount(timelineDuration(timeline), fps);
  const totalAudioFrames = Math.round((frames * MIX_RATE) / fps);
  const inputs = audibleClips(timeline, view).map(({ clip, gain }) => sources.audio(clip, gain));
  const open = new Map<string, { frames: ClipFrames; end: number }>();
  let audioCursor = 0;

  const pumpAudio = async (until: number) => {
    const limit = Math.min(until, totalAudioFrames);
    while (audioCursor < limit) {
      const count = Math.min(AUDIO_WINDOW, limit - audioCursor);
      await prepareWindow(audioCursor, count, inputs);
      const [left, right] = mixWindow(audioCursor, count, inputs);
      const data = new Float32Array(count * 2);
      data.set(left); data.set(right, count);
      const sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: 2, sampleRate: MIX_RATE, timestamp: audioCursor / MIX_RATE });
      await audioSource.add(sample);
      sample.close();
      audioCursor += count;
    }
  };

  const closeAll = () => {
    for (const entry of open.values()) entry.frames.close();
    open.clear();
    for (const input of inputs) input.close?.();
  };

  try {
    await output.start();
    for (let frame = 0; frame < frames; frame++) {
      signal.throwIfAborted();
      const at = frameTimeMs(frame, fps);
      await pumpAudio(Math.round((at / 1000 + 1) * MIX_RATE));

      context.setTransform(1, 0, 0, 1, 0, 0);
      context.fillStyle = "#000";
      context.fillRect(0, 0, size.width, size.height);
      for (const layer of visualLayersAt(timeline, at, view)) {
        let entry = open.get(layer.clip.id);
        if (entry === undefined) {
          entry = { frames: sources.frames(layer.clip), end: layer.clip.start + layer.clip.duration };
          open.set(layer.clip.id, entry);
        }
        const image = await entry.frames.at(layer.sourceTimeMs);
        if (image === null) continue;
        const [a, b, c, d, e, f] = layerMatrix(layer.clip, sequence);
        context.setTransform(a * scale, b * scale, c * scale, d * scale, e * scale, f * scale);
        drawLayer(context, image, sequence);
      }
      // A clip that has ended will not be drawn again: release its decoder and frame.
      for (const [id, entry] of open) if (entry.end <= at) { entry.frames.close(); open.delete(id); }

      await videoSource.add(frame / fps, 1 / fps);
      options.onProgress({ frame: frame + 1, frames });
      signal.throwIfAborted();
    }
    await pumpAudio(totalAudioFrames);
    await output.finalize();
    if (target.kind === "file") await target.writable.close();
    closeAll();
    sources.dispose();
    if (target.kind === "memory") {
      const buffer = (outputTarget as BufferTarget).buffer;
      return { blob: new Blob(buffer === null ? [] : [buffer], { type: "video/mp4" }) };
    }
    return {};
  } catch (error) {
    try { await output.cancel(); } catch { /* Already failed; the original error matters. */ }
    if (target.kind === "file") {
      try { await target.writable.abort(); } catch { /* The file may already be closed by the browser. */ }
    }
    closeAll();
    sources.dispose();
    throw error;
  }
}

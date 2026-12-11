import { ALL_FORMATS, AudioBufferSink, BlobSource, Input, VideoSampleSink, type InputAudioTrack, type InputVideoTrack, type VideoSample } from "mediabunny";
import { assetById, type Clip, type Timeline } from "@cutroom/engine";
import { readLocalAsset } from "../share/publish";
import { useEditingCopies } from "../media/editingCopy";
import { MIX_RATE, StreamResampler, type MixInput } from "./audio";
import { audibleClips, frameCount, frameTimeMs, type ViewFilter } from "./plan";

export type RenderProblem = { kind: "missing" | "undecodable"; assetId: string; name: string };
export type LayerImage = { kind: "sample"; sample: VideoSample } | { kind: "bitmap"; bitmap: ImageBitmap };

export interface ClipFrames {
  /** The frame shown at `sourceTimeMs`. Calls must not go backwards. Past the end, the last frame holds. */
  at(sourceTimeMs: number): Promise<LayerImage | null>;
  close(): void;
}

export interface RenderSources {
  frames(clip: Clip): ClipFrames;
  audio(clip: Clip, gain: number): MixInput;
  dispose(): void;
}

type Loader = (assetId: string) => Promise<Blob | null>;

interface OpenedMedia {
  input: Input | null;
  video: InputVideoTrack | null;
  audio: InputAudioTrack | null;
  bitmap: ImageBitmap | null;
}

/** Times (ms, source clock) at which the render draws this clip: its output frames at the timeline's fps. */
function clipFrameTimes(clip: Clip, fps: number): number[] {
  const times: number[] = [];
  const first = Math.max(0, Math.ceil((clip.start * fps) / 1000 - 1e-9));
  const last = frameCount(clip.start + clip.duration, fps);
  for (let frame = first; frame < last; frame++) {
    const at = frameTimeMs(frame, fps);
    if (at >= clip.start && at < clip.start + clip.duration) times.push(clip.inPoint + (at - clip.start));
  }
  return times;
}

async function openMedia(blob: Blob, needVideo: boolean, needAudio: boolean): Promise<OpenedMedia | null> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const video = needVideo ? await input.getPrimaryVideoTrack() : null;
    if (needVideo && (video === null || !(await video.canDecode()))) { input.dispose(); return null; }
    const audio = needAudio ? await input.getPrimaryAudioTrack() : null;
    if (audio !== null && !(await audio.canDecode())) { input.dispose(); return null; }
    return { input, video, audio, bitmap: null };
  } catch {
    input.dispose();
    return null;
  }
}

async function editingCopy(assetId: string): Promise<Blob | null> {
  const url = useEditingCopies.getState().get(assetId)?.url;
  if (url === undefined) return null;
  try {
    const response = await fetch(url);
    return response.ok ? await response.blob() : null;
  } catch {
    return null;
  }
}

/**
 * Loads and opens every asset the render needs, once. Missing or
 * undecodable media stop the render here, before a file is chosen, and
 * every problem asset is named.
 */
export async function openSources(timeline: Timeline, view: ViewFilter, load: Loader = readLocalAsset):
  Promise<{ ok: true; sources: RenderSources } | { ok: false; problems: readonly RenderProblem[] }> {
  const fps = timeline.fps ?? 30;
  const needs = new Map<string, { video: boolean; audio: boolean; first: number }>();
  const note = (assetId: string, key: "video" | "audio", start: number) => {
    const entry = needs.get(assetId) ?? { video: false, audio: false, first: start };
    entry[key] = true;
    entry.first = Math.min(entry.first, start);
    needs.set(assetId, entry);
  };
  for (const clip of Object.values(timeline.clips)) {
    const track = timeline.tracks.find((candidate) => candidate.id === clip.trackId);
    const kind = assetById(timeline, clip.assetId)?.kind;
    if (track?.kind === "video" && !view.hiddenTrackIds.includes(track.id) && (kind === "video" || kind === "image")) note(clip.assetId, "video", clip.start);
  }
  for (const { clip } of audibleClips(timeline, view)) note(clip.assetId, "audio", clip.start);

  const opened = new Map<string, OpenedMedia>();
  const problems: RenderProblem[] = [];
  const ordered = [...needs.entries()].sort((a, b) => a[1].first - b[1].first);
  for (const [assetId, need] of ordered) {
    const asset = assetById(timeline, assetId);
    const name = asset?.name ?? assetId;
    const blob = await load(assetId);
    if (blob === null) { problems.push({ kind: "missing", assetId, name }); continue; }
    if (asset?.kind === "image") {
      try { opened.set(assetId, { input: null, video: null, audio: null, bitmap: await createImageBitmap(blob) }); }
      catch { problems.push({ kind: "undecodable", assetId, name }); }
      continue;
    }
    // An audio file must have a decodable audio track; a video may be silent.
    const needAudioTrack = need.audio;
    let media = await openMedia(blob, need.video, needAudioTrack);
    if (media === null) {
      const copy = await editingCopy(assetId);
      if (copy !== null) media = await openMedia(copy, need.video, needAudioTrack);
    }
    if (media === null || (asset?.kind === "audio" && media.audio === null)) {
      media?.input?.dispose();
      problems.push({ kind: "undecodable", assetId, name });
      continue;
    }
    opened.set(assetId, media);
  }

  const disposeAll = () => {
    for (const media of opened.values()) { media.input?.dispose(); media.bitmap?.close(); }
    opened.clear();
  };
  if (problems.length > 0) { disposeAll(); return { ok: false, problems }; }

  const sources: RenderSources = {
    frames(clip) {
      const media = opened.get(clip.assetId);
      if (media?.bitmap) {
        const bitmap = media.bitmap;
        return { at: async () => ({ kind: "bitmap", bitmap }), close: () => {} };
      }
      if (!media?.video) return { at: async () => null, close: () => {} };
      const times = clipFrameTimes(clip, fps);
      const iterator = new VideoSampleSink(media.video).samplesAtTimestamps(times.map((ms) => ms / 1000));
      let index = 0;
      let current: VideoSample | null = null;
      return {
        async at(sourceTimeMs) {
          // Consume until the requested time; earlier frames the caller skipped are closed.
          while (index < times.length && times[index]! <= sourceTimeMs + 1e-6) {
            const next = await iterator.next();
            index++;
            if (next.done) { index = times.length; break; }
            if (next.value !== null) {
              if (current !== null && current !== next.value) current.close();
              current = next.value;
            }
          }
          return current === null ? null : { kind: "sample", sample: current };
        },
        close() {
          current?.close();
          current = null;
          void iterator.return(undefined);
        },
      };
    },
    audio(clip, gain) {
      const startFrame = Math.round((clip.start * MIX_RATE) / 1000);
      const frames = Math.round((clip.duration * MIX_RATE) / 1000);
      const track = opened.get(clip.assetId)?.audio ?? null;
      if (track === null) return { startFrame, frames, gain, read: (n) => [new Float32Array(n), new Float32Array(n)] };
      const from = clip.inPoint / 1000;
      const iterator = new AudioBufferSink(track).buffers(from, clip.outPoint / 1000);
      let resampler: StreamResampler | null = null;
      let finished = false;
      return {
        startFrame, frames, gain,
        async fill(n) {
          while (!finished && (resampler === null || resampler.available() < n)) {
            const next = await iterator.next();
            if (next.done) { finished = true; resampler?.end(); break; }
            const { buffer, timestamp } = next.value;
            resampler ??= new StreamResampler(buffer.sampleRate);
            // Decoders start at a packet boundary; drop the samples before inPoint.
            const skip = Math.max(0, Math.round((from - timestamp) * buffer.sampleRate));
            if (skip >= buffer.length) continue;
            resampler.push(Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, c) => buffer.getChannelData(c).subarray(skip)));
          }
        },
        read(n) {
          return resampler === null ? [new Float32Array(n), new Float32Array(n)] : resampler.pull(n);
        },
        close() { void iterator.return(undefined); },
      };
    },
    dispose: disposeAll,
  };
  return { ok: true, sources };
}

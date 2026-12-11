import { assetById, isUnchanged, type Clip, type Timeline, type Track } from "@cutroom/engine";
import { playbackGain, resolvePlaybackLayers } from "../playback";
import { currentCommit, type Repo } from "../vcs";

/** The view's track toggles: the render leaves out what the preview leaves out. */
export interface ViewFilter {
  readonly hiddenTrackIds: readonly string[];
  readonly mutedTrackIds: readonly string[];
}

export function frameCount(durationMs: number, fps: number): number {
  return Math.ceil((durationMs * fps) / 1000);
}

export function frameTimeMs(frame: number, fps: number): number {
  return (frame * 1000) / fps;
}

export interface VisualLayer {
  readonly clip: Clip;
  readonly track: Track;
  readonly assetKind: "video" | "image";
  readonly sourceTimeMs: number;
}

/** Layers drawn at `ms`, bottom to top, resolved exactly as the program monitor resolves them. */
export function visualLayersAt(timeline: Timeline, ms: number, view: ViewFilter): readonly VisualLayer[] {
  const layers: VisualLayer[] = [];
  for (const layer of resolvePlaybackLayers(timeline, ms, view.hiddenTrackIds)) {
    if (layer.track.kind !== "video") continue;
    const kind = assetById(timeline, layer.clip.assetId)?.kind;
    if (kind !== "video" && kind !== "image") continue;
    layers.push({ clip: layer.clip, track: layer.track, assetKind: kind, sourceTimeMs: layer.sourceTimeMs });
  }
  return layers;
}

export interface AudibleClip {
  readonly clip: Clip;
  readonly gain: number;
}

/**
 * Every clip the preview would play sound for: video and audio assets on any
 * track that is neither hidden nor muted, with a gain above zero.
 */
export function audibleClips(timeline: Timeline, view: ViewFilter): readonly AudibleClip[] {
  const heard: AudibleClip[] = [];
  for (const clip of Object.values(timeline.clips)) {
    const track = timeline.tracks.find((candidate) => candidate.id === clip.trackId);
    if (track === undefined || view.hiddenTrackIds.includes(track.id)) continue;
    const kind = assetById(timeline, clip.assetId)?.kind;
    if (kind !== "video" && kind !== "audio") continue;
    const gain = playbackGain(clip, track, view.mutedTrackIds);
    if (gain > 0) heard.push({ clip, gain });
  }
  return heard.sort((a, b) => a.clip.start - b.clip.start || a.clip.id.localeCompare(b.clip.id));
}

export function excludedTracks(timeline: Timeline, view: ViewFilter): readonly { name: string; reason: "hidden" | "muted" }[] {
  const excluded: { name: string; reason: "hidden" | "muted" }[] = [];
  for (const track of timeline.tracks) {
    if (view.hiddenTrackIds.includes(track.id)) excluded.push({ name: track.name, reason: "hidden" });
    else if (view.mutedTrackIds.includes(track.id)) excluded.push({ name: track.name, reason: "muted" });
  }
  return excluded;
}

function slug(text: string): string {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** `<project>-<branch>-<commit>[-edited].mp4`, so a render says which version it shows. */
export function renderFileName({ projectName, repo, timeline }: { projectName: string; repo: Repo | null; timeline: Timeline }): string {
  const project = slug(projectName) || "cutroom";
  if (repo === null) return `${project}.mp4`;
  const head = currentCommit(repo);
  const branch = repo.detachedAt !== null ? "detached" : slug(repo.currentBranch) || "branch";
  const edited = isUnchanged(head.timeline, timeline) ? "" : "-edited";
  return `${project}-${branch}-${slug(head.id) || head.id}${edited}.mp4`;
}

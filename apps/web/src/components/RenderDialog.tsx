import { useEffect, useRef, useState } from "react";
import { isUnchanged, timelineDuration, type Timeline } from "@cutroom/engine";
import { currentCommit, type Repo } from "../lib/vcs";
import { outputSize, sequenceSize } from "../lib/render/geometry";
import { excludedTracks, type ViewFilter } from "../lib/render/plan";
import { cancelRender, closeRenderDialog, savesToFile, startRender, useRenderJob, type RenderJob } from "../lib/render/renderJob";
import { useEditorStore } from "../store";
import { useVcsStore } from "../vcsStore";
import { useUiStore } from "../uiStore";
import { Button } from "./ui/button";

export function progressText(frame: number, frames: number): string {
  const percent = frames === 0 ? 0 : Math.floor((frame / frames) * 100);
  return `Rendering · ${percent}% · frame ${frame} of ${frames}`;
}

/** A rough size: about 0.1 bits per pixel per frame at high quality. */
function estimatedBytes(timeline: Timeline, scale: 1 | 0.5): number {
  const size = outputSize(sequenceSize(timeline), scale);
  const fps = timeline.fps ?? 30;
  return (size.width * size.height * fps * 0.1 / 8) * (timelineDuration(timeline) / 1000);
}

export interface RenderDialogViewProps {
  readonly timeline: Timeline;
  readonly repo: Repo | null;
  readonly view: ViewFilter;
  readonly job: RenderJob;
  readonly scale: 1 | 0.5;
  /** True when the browser can stream straight to a chosen file. */
  readonly savesToFile: boolean;
  onScale(scale: 1 | 0.5): void;
  onRender(): void;
  onCancel(): void;
  onClose(): void;
}

export function RenderDialogView({ timeline, repo, view, job, scale, savesToFile: toFile, onScale, onRender, onCancel, onClose }: RenderDialogViewProps) {
  const sequence = sequenceSize(timeline);
  const full = outputSize(sequence, 1);
  const half = outputSize(sequence, 0.5);
  const empty = Object.keys(timeline.clips).length === 0;
  const unsaved = repo !== null && !isUnchanged(currentCommit(repo).timeline, timeline);
  const excluded = excludedTracks(timeline, view);
  const busy = job.state === "checking" || job.state === "rendering";
  const large = !toFile && estimatedBytes(timeline, scale) > 1_000_000_000;

  return <div className="confirm-dialog-inner render-dialog-inner">
    <h2 id="render-dialog-title">Render MP4</h2>
    <fieldset className="render-sizes" disabled={busy}>
      <legend className="sr-only">Size</legend>
      <label><input type="radio" name="render-size" checked={scale === 1} onChange={() => onScale(1)} /> Full size ({full.width} × {full.height})</label>
      <label><input type="radio" name="render-size" checked={scale === 0.5} onChange={() => onScale(0.5)} /> Half size ({half.width} × {half.height})</label>
    </fieldset>
    {unsaved && <p className="share-help">Renders the timeline as it is now, including edits not saved as a version.</p>}
    {excluded.length > 0 && <p className="share-help">Left out, as in the preview: {excluded.map((track) => `${track.name} (${track.reason})`).join(", ")}.</p>}
    {large && <p className="share-warning">This render may be over 1 GB, and this browser holds it in memory until it downloads. Half size, or Chrome or Edge, avoids that.</p>}
    {job.state === "checking" && <p role="status" className="share-help">Checking media…</p>}
    {job.state === "rendering" && <div className="share-progress" role="status">
      <span>{progressText(job.frame, job.frames)}</span>
      <progress max={Math.max(job.frames, 1)} value={job.frame} />
    </div>}
    {job.opus && (job.state === "rendering" || job.state === "done") && <p className="share-help">Audio is Opus: plays in browsers and VLC, not in QuickTime.</p>}
    {job.state === "done" && job.message !== null && <p role="status" className="share-notice">{job.message}</p>}
    {(job.state === "failed" || job.state === "cancelled") && job.message !== null && <p role="alert" className="share-error">{job.message}</p>}
    <div className="confirm-dialog-actions">
      {busy
        ? <Button type="button" size="sm" variant="outline" onClick={onCancel}>Cancel render</Button>
        : <>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>Close</Button>
          <Button type="button" size="sm" disabled={empty} title={empty ? "Add clips to render." : undefined} onClick={onRender}>Render</Button>
        </>}
    </div>
  </div>;
}

/** The Render MP4 dialog. Mounted once in App; Export → Render MP4 opens it. */
export function RenderDialog() {
  const job = useRenderJob();
  const timeline = useEditorStore((state) => state.timeline);
  const repo = useVcsStore((state) => state.repo);
  const hiddenTrackIds = useUiStore((state) => state.hiddenTrackIds);
  const mutedTrackIds = useUiStore((state) => state.mutedTrackIds);
  const [scale, setScale] = useState<1 | 0.5>(1);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (job.dialogOpen && !dialog.open) dialog.showModal();
    if (!job.dialogOpen && dialog.open) dialog.close();
  }, [job.dialogOpen]);

  return <dialog ref={ref} className="confirm-dialog is-neutral render-dialog" aria-labelledby="render-dialog-title"
    onCancel={(event) => { event.preventDefault(); closeRenderDialog(); }}>
    {job.dialogOpen && <RenderDialogView timeline={timeline} repo={repo} view={{ hiddenTrackIds, mutedTrackIds }} job={job}
      scale={scale} savesToFile={savesToFile()} onScale={setScale}
      onRender={() => void startRender({ scale })} onCancel={cancelRender} onClose={closeRenderDialog} />}
  </dialog>;
}

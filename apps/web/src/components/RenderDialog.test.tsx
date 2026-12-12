import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyTimeline, makeClip, putAsset, type Timeline } from "@cutroom/engine";
import { ExportMenuPanel } from "./ExportMenu";
import { RenderDialogView, progressText, type RenderDialogViewProps } from "./RenderDialog";
import { createRepo } from "../lib/vcs";
import { useEditorStore } from "../store";
import { useVcsStore } from "../vcsStore";
import { useUiStore } from "../uiStore";
import { startRender, useRenderJob } from "../lib/render/renderJob";

const seen = vi.hoisted(() => ({ timelines: [] as unknown[], during: null as null | (() => void) }));
vi.mock("../lib/render/renderSequence", () => ({
  chooseCodecs: vi.fn(async () => ({ video: "avc", audio: "aac" })),
  renderSequence: vi.fn(async (options: { timeline: unknown }) => {
    seen.timelines.push(options.timeline);
    seen.during?.();
    return { blob: new Blob(["mp4"], { type: "video/mp4" }) };
  }),
}));
vi.mock("../lib/render/sources", () => ({
  openSources: vi.fn(async () => ({ ok: true, sources: { frames: vi.fn(), audio: vi.fn(), dispose: vi.fn() } })),
}));

function film(): Timeline {
  let timeline: Timeline = { ...emptyTimeline("my-film"), fps: 30 };
  timeline = putAsset(timeline, { id: "film", kind: "video", duration: 5000, width: 1920, height: 1080, name: "film.mp4" });
  const clip = makeClip({ id: "a", trackId: "v1", assetId: "film", start: 0, inPoint: 0, duration: 2000, volume: 1 });
  return { ...timeline, clips: { a: clip } };
}

function view(overrides: Partial<RenderDialogViewProps> = {}): string {
  const timeline = film();
  const props: RenderDialogViewProps = {
    timeline, repo: createRepo(timeline, "QA"), view: { hiddenTrackIds: [], mutedTrackIds: [] },
    job: { state: "idle", frame: 0, frames: 0, message: null, fileName: null, opus: false },
    scale: 1, savesToFile: true, onScale: () => {}, onRender: () => {}, onCancel: () => {}, onClose: () => {},
    ...overrides,
  };
  return renderToStaticMarkup(<RenderDialogView {...props} />);
}

beforeEach(() => {
  seen.timelines.length = 0;
  seen.during = null;
  useRenderJob.setState({ state: "idle", frame: 0, frames: 0, message: null, fileName: null, opus: false });
  useUiStore.setState({ hiddenTrackIds: [], mutedTrackIds: [] });
});

describe("export menu", () => {
  it("offers Render MP4 and no longer says rendering is unavailable", () => {
    const html = renderToStaticMarkup(<ExportMenuPanel timeline={film()} onDownload={() => {}} onRender={() => {}} />);
    expect(html).toContain("Render MP4");
    expect(html).toContain("A video file of the current cut, with sound.");
    expect(html).toContain("Timeline files for other editors, or a rendered MP4.");
    expect(html).not.toContain("Rendered MP4 export is not available.");
  });
});

describe("render dialog", () => {
  it("uses the dialog's padded layout, like every other in-app dialog", () => {
    expect(view()).toMatch(/^<div class="confirm-dialog-inner render-dialog-inner">/);
  });

  it("offers full and half size from the sequence", () => {
    const html = view();
    expect(html).toContain("Render MP4");
    expect(html).toContain("Full size (1920 × 1080)");
    expect(html).toContain("Half size (960 × 540)");
  });

  it("notes unsaved edits only when the timeline differs from the current version", () => {
    const note = "Renders the timeline as it is now, including edits not saved as a version.";
    expect(view()).not.toContain(note);
    const saved = film();
    const moved = { ...saved, clips: { a: { ...saved.clips.a!, start: 500 } } };
    expect(view({ timeline: moved, repo: createRepo(saved, "QA") })).toContain(note);
  });

  it("names the tracks left out, as the preview does", () => {
    const timeline = { ...film(), tracks: [...film().tracks, { id: "v2", kind: "video" as const, name: "V2", muted: false }] };
    const ordered = { ...timeline, tracks: [timeline.tracks[0]!, timeline.tracks[2]!, timeline.tracks[1]!] };
    expect(view({ timeline: ordered, view: { hiddenTrackIds: ["v2"], mutedTrackIds: ["a1"] } }))
      .toContain("Left out, as in the preview: V2 (hidden), A1 (muted).");
  });

  it("disables Render on an empty timeline", () => {
    const html = view({ timeline: emptyTimeline("empty") });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Add clips to render\."[^>]*>Render<\/button>|<button[^>]*title="Add clips to render\."[^>]*disabled=""[^>]*>Render<\/button>/);
  });

  it("shows progress with percent and frames", () => {
    expect(progressText(1260, 3000)).toBe("Rendering · 42% · frame 1260 of 3000");
    expect(view({ job: { state: "rendering", frame: 1260, frames: 3000, message: null, fileName: null, opus: false } })).toContain("Rendering · 42% · frame 1260 of 3000");
  });

  it("shows the Opus note and the saved file name", () => {
    const html = view({ job: { state: "done", frame: 60, frames: 60, message: "Saved my-film-main-c0.mp4.", fileName: "my-film-main-c0.mp4", opus: true } });
    expect(html).toContain("Saved my-film-main-c0.mp4.");
    expect(html).toContain("Audio is Opus: plays in browsers and VLC, not in QuickTime.");
  });

  it("warns before a large in-memory render", () => {
    const long = { ...film(), clips: { a: { ...film().clips.a!, duration: 3_600_000, outPoint: 3_600_000 } } };
    expect(view({ timeline: long, savesToFile: false })).toContain("over 1 GB");
    expect(view({ timeline: long, savesToFile: true })).not.toContain("over 1 GB");
  });
});

describe("render job", () => {
  it("startRender snapshots the timeline", async () => {
    const timeline = film();
    useEditorStore.getState().loadTimeline(timeline);
    useVcsStore.setState({ repo: createRepo(timeline, "QA") });
    seen.during = () => useEditorStore.getState().dispatch({ type: "moveClip", clipId: "a", start: 900 });
    const download = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal("document", { createElement: () => ({ click: vi.fn() }) });
    await startRender({ scale: 1 });
    expect((seen.timelines[0] as Timeline).clips.a!.start).toBe(0);
    expect(useEditorStore.getState().timeline.clips.a!.start).toBe(900);
    expect(useRenderJob.getState().state).toBe("done");
    expect(useRenderJob.getState().message).toBe("Saved my-film-main-c0.mp4.");
    download.mockRestore();
    vi.unstubAllGlobals();
  });

  it("cancelling the save picker returns to idle", async () => {
    useEditorStore.getState().loadTimeline(film());
    const pickFile = vi.fn(async () => { throw new DOMException("The user aborted a request.", "AbortError"); });
    await startRender({ scale: 1, pickFile });
    expect(pickFile).toHaveBeenCalledWith("my-film-main-c0.mp4");
    expect(useRenderJob.getState().state).toBe("idle");
    expect(seen.timelines).toHaveLength(0);
  });

  it("a failure while checking media ends the job so the dialog can close", async () => {
    useEditorStore.getState().loadTimeline(film());
    const { openSources } = await import("../lib/render/sources");
    vi.mocked(openSources).mockRejectedValueOnce(new Error("Could not read local media."));
    await startRender({ scale: 1, pickFile: vi.fn() });
    expect(useRenderJob.getState().state).toBe("failed");
    expect(useRenderJob.getState().message).toBe("Could not read local media.");
    expect(seen.timelines).toHaveLength(0);
  });
});

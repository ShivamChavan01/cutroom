import { create } from "zustand";
import { useEditorStore } from "../../store";
import { useVcsStore } from "../../vcsStore";
import { useUiStore } from "../../uiStore";
import { renderFileName, type ViewFilter } from "./plan";
import type { RenderProblem } from "./sources";

export type RenderState = "idle" | "checking" | "rendering" | "done" | "failed" | "cancelled";

export interface RenderJob {
  readonly state: RenderState;
  readonly frame: number;
  readonly frames: number;
  readonly message: string | null;
  readonly fileName: string | null;
  /** True when the browser could only encode Opus audio. */
  readonly opus: boolean;
}

export const useRenderJob = create<RenderJob & { readonly dialogOpen: boolean }>(() => ({
  state: "idle", frame: 0, frames: 0, message: null, fileName: null, opus: false, dialogOpen: false,
}));

let controller: AbortController | null = null;

export function openRenderDialog(): void {
  const { state } = useRenderJob.getState();
  useRenderJob.setState({ dialogOpen: true, ...(state === "rendering" || state === "checking" ? {} : { state: "idle", message: null }) });
}

export function closeRenderDialog(): void {
  const { state } = useRenderJob.getState();
  if (state === "rendering" || state === "checking") return;
  useRenderJob.setState({ dialogOpen: false });
}

export function cancelRender(): void {
  controller?.abort();
}

export function problemMessage(problems: readonly RenderProblem[]): string {
  const missing = problems.filter((problem) => problem.kind === "missing").map((problem) => problem.name);
  const undecodable = problems.filter((problem) => problem.kind === "undecodable").map((problem) => problem.name);
  return [
    missing.length > 0 ? `Not available on this device: ${missing.join(", ")}.` : "",
    undecodable.length > 0 ? `This browser cannot decode: ${undecodable.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
}

type PickFile = (name: string) => Promise<FileSystemFileHandle>;

function browserPicker(): PickFile | undefined {
  const picker = (globalThis as { showSaveFilePicker?: (options: unknown) => Promise<FileSystemFileHandle> }).showSaveFilePicker;
  if (typeof picker !== "function") return undefined;
  return (name) => picker({ suggestedName: name, types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }] });
}

export function savesToFile(): boolean {
  return browserPicker() !== undefined;
}

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError"
  || (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError");

/**
 * Renders the timeline as it is when the button is pressed. Codecs and media
 * are checked before a file is chosen, so a render that cannot finish never
 * leaves an empty file behind.
 */
export async function startRender({ scale, pickFile = browserPicker() }: { scale: 1 | 0.5; pickFile?: PickFile }): Promise<void> {
  const timeline = useEditorStore.getState().timeline;
  const repo = useVcsStore.getState().repo;
  const ui = useUiStore.getState();
  const view: ViewFilter = { hiddenTrackIds: [...ui.hiddenTrackIds], mutedTrackIds: [...ui.mutedTrackIds] };
  const fileName = renderFileName({ projectName: timeline.id, repo, timeline });
  useRenderJob.setState({ state: "checking", frame: 0, frames: 0, message: null, fileName: null, opus: false });

  // Anything thrown while checking must end the job: the dialog cannot close while it is checking.
  let prepared;
  try {
    const [{ chooseCodecs, renderSequence }, { openSources }, { outputSize, sequenceSize }] = await Promise.all([
      import("./renderSequence"), import("./sources"), import("./geometry"),
    ]);
    const codecs = await chooseCodecs(outputSize(sequenceSize(timeline), scale));
    if ("error" in codecs) { useRenderJob.setState({ state: "failed", message: codecs.error }); return; }
    const opened = await openSources(timeline, view);
    if (!opened.ok) { useRenderJob.setState({ state: "failed", message: problemMessage(opened.problems) }); return; }
    prepared = { renderSequence, codecs, opened };
  } catch (error) {
    useRenderJob.setState({ state: "failed", message: error instanceof Error ? error.message : "The render could not start." });
    return;
  }
  const { renderSequence, codecs, opened } = prepared;

  let writable: FileSystemWritableFileStream | null = null;
  let savedName = fileName;
  if (pickFile !== undefined) {
    try {
      const handle = await pickFile(fileName);
      savedName = handle.name || fileName;
      writable = await handle.createWritable();
    } catch (error) {
      opened.sources.dispose();
      useRenderJob.setState(isAbort(error) ? { state: "idle" } : { state: "failed", message: error instanceof Error ? error.message : "Could not open the file." });
      return;
    }
  }

  controller = new AbortController();
  useRenderJob.setState({ state: "rendering", opus: codecs.audio === "opus" });
  try {
    const result = await renderSequence({
      timeline, view, scale, signal: controller.signal, sources: opened.sources,
      onProgress: ({ frame, frames }) => useRenderJob.setState({ frame, frames }),
    }, writable === null ? { kind: "memory" } : { kind: "file", writable }, codecs);
    if (result.blob !== undefined) downloadBlob(result.blob, fileName);
    useRenderJob.setState({ state: "done", fileName: savedName, message: `Saved ${savedName}.` });
  } catch (error) {
    useRenderJob.setState(isAbort(error)
      ? { state: "cancelled", message: "Render cancelled. Nothing was saved." }
      : { state: "failed", message: error instanceof Error ? error.message : "The render failed." });
  } finally {
    controller = null;
  }
}

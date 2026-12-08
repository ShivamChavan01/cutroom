import { create } from "zustand";
import { createHistory } from "@cutroom/engine";
import { SAMPLE_MEDIA, type OpenShareResponse } from "../../../server/shareProtocol";
import { registerAssetUrls } from "../assets";
import { deserializeProject, toRepo, type RestoredProject } from "../persistence/project";
import { useEditorStore } from "../../store";
import { useVcsStore } from "../../vcsStore";
import { useProductionStore } from "../../productionStore";

/** What the viewer knows about the share this tab opened. */
interface SharedViewState {
  readonly title: string | null;
  readonly updatedAt: number | null;
  readonly cuts: number;
  readonly versions: number;
  readonly expiresAt: number | null;
  readonly error: string | null;
}

export const useSharedView = create<SharedViewState>(() => ({ title: null, updatedAt: null, cuts: 0, versions: 0, expiresAt: null, error: null }));

export async function fetchShare(id: string, fetcher: typeof fetch = fetch, apiBase = "/api/share"): Promise<OpenShareResponse> {
  let response: Response;
  try { response = await fetcher(`${apiBase}/${encodeURIComponent(id)}`); }
  catch { throw new Error("Could not reach the share server. Check your connection and reload."); }
  if (!response.ok) {
    let message = `The share server answered ${response.status}.`;
    try {
      const body = await response.json() as { error?: unknown };
      if (typeof body.error === "string") message = body.error;
    } catch { /* Keep the status message. */ }
    throw new Error(message);
  }
  return await response.json() as OpenShareResponse;
}

/** Asset id → streamable URL, for every file the share lists. */
export function shareMediaUrls(opened: OpenShareResponse, baseUrl: string = import.meta.env.BASE_URL): Map<string, string> {
  const urls = new Map<string, string>();
  for (const [assetId, media] of Object.entries(opened.manifest.media)) {
    const sample = SAMPLE_MEDIA[media.sha256];
    const url = sample === undefined ? opened.mediaUrls[media.sha256] : `${baseUrl}${sample.path}`;
    if (url !== undefined) urls.set(assetId, url);
  }
  return urls;
}

/**
 * The share as an editor project, opened on its default cut. Runs the same
 * validation as a project restored from this device: malformed commits, a
 * missing parent or a cyclic graph are refused, not half-loaded.
 */
export function sharedProject(opened: OpenShareResponse): RestoredProject {
  const { repo, defaultBranch } = opened.manifest;
  const head = repo.commits[repo.branches[defaultBranch] ?? ""];
  const base = typeof head === "object" && head !== null && "timeline" in head ? head.timeline : null;
  return deserializeProject(JSON.stringify({
    version: 2,
    pending: null,
    history: { base, log: [], cursor: 0 },
    repo: { commits: repo.commits, branches: repo.branches, currentBranch: defaultBranch, detachedAt: null },
  }));
}

export function describeShare(opened: OpenShareResponse): void {
  useSharedView.setState({
    title: opened.manifest.title,
    updatedAt: opened.updatedAt,
    cuts: Object.keys(opened.manifest.repo.branches).length,
    versions: Object.keys(opened.manifest.repo.commits).length,
    expiresAt: opened.expiresAt ?? null,
    error: null,
  });
}

/** Load the share into the editor as a fresh copy on this device. */
export function installSharedProject(opened: OpenShareResponse): void {
  const project = sharedProject(opened);
  useProductionStore.getState().clear();
  registerAssetUrls(shareMediaUrls(opened));
  useEditorStore.getState().restoreHistory(createHistory(project.history.base));
  useVcsStore.getState().restoreRepo(toRepo(project.repo));
  useEditorStore.getState().setPlayhead(0);
}

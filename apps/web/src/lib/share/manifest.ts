import type { Asset } from "@cutroom/engine";
import { SHARE_MANIFEST_VERSION, type ShareManifest, type ShareMedia } from "../../../server/shareProtocol";
import { ancestors, type Commit, type Repo } from "../vcs";

/**
 * What a share contains: the chosen cuts, every version those cuts grew
 * from, and the media those versions use. Undo history, unfinished merges,
 * production briefs and assistant conversations stay on this device.
 */

/** Every commit reachable from the chosen branches, parents included. */
export function reachableCommits(repo: Repo, branches: readonly string[]): Record<string, Commit> {
  const out: Record<string, Commit> = {};
  for (const name of branches) {
    const head = repo.branches[name];
    if (head === undefined) throw new Error(`There is no cut named "${name}".`);
    for (const id of ancestors(repo, head)) {
      const commit = repo.commits[id];
      if (commit !== undefined) out[id] = commit;
    }
  }
  return out;
}

/** Every source file a set of versions refers to, keyed by asset id. */
export function sharedAssets(commits: Readonly<Record<string, Commit>>): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  for (const commit of Object.values(commits)) {
    for (const [id, asset] of Object.entries(commit.timeline.assets)) {
      if (!assets.has(id)) assets.set(id, asset);
    }
  }
  return assets;
}

export function buildShareManifest(input: {
  readonly repo: Repo;
  readonly branches: readonly string[];
  readonly defaultBranch: string;
  readonly title: string;
  /** Stored file for each asset id returned by `sharedAssets`. */
  readonly media: ReadonlyMap<string, ShareMedia>;
}): ShareManifest {
  if (input.branches.length === 0) throw new Error("Choose at least one cut to share.");
  if (!input.branches.includes(input.defaultBranch)) throw new Error("The opening cut must be one of the shared cuts.");
  const commits = reachableCommits(input.repo, input.branches);
  const media: Record<string, ShareMedia> = {};
  for (const id of sharedAssets(commits).keys()) {
    const file = input.media.get(id);
    if (file === undefined) throw new Error(`Media for asset ${id} is missing.`);
    media[id] = file;
  }
  const branches: Record<string, string> = {};
  for (const name of input.branches) branches[name] = input.repo.branches[name] as string;
  return {
    version: SHARE_MANIFEST_VERSION,
    title: input.title.trim().slice(0, 200) || "Untitled project",
    defaultBranch: input.defaultBranch,
    repo: { commits, branches },
    media,
  };
}

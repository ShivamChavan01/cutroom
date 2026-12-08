import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyOp, emptyTimeline, makeClip } from "@cutroom/engine";
import { fileShareStorage, shareHandler } from "../../../server/share";
import { DEMO_AUDIO_ID, DEMO_BRANCH, DEMO_VIDEO_ID, createDemoProject } from "../demo/project";
import { commit, createRepo, head } from "../vcs";
import { useEditorStore } from "../../store";
import { useVcsStore } from "../../vcsStore";
import { resolveAssetUrl } from "../assets";
import { buildShareManifest, reachableCommits, sharedAssets } from "./manifest";
import { Sha256, sha256Hex } from "./sha256";
import { publishShare, sharesOnlySample, type PublishProgress, type Uploader } from "./publish";
import { SAMPLE_MEDIA } from "../../../server/shareProtocol";
import { fetchShare, installSharedProject, sharedProject, shareMediaUrls } from "./open";

const publicDir = fileURLToPath(new URL("../../../public/demo/", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function server() {
  const root = await mkdtemp(join(tmpdir(), "cutroom-share-client-"));
  const handler = shareHandler(fileShareStorage(root));
  const app = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => { app.closeAllConnections(); app.close(() => resolve()); });
    await rm(root, { recursive: true, force: true });
  });
  const address = app.address();
  if (address === null || typeof address === "string") throw new Error("No listener");
  const base = `http://127.0.0.1:${address.port}`;
  const uploads: string[] = [];
  const uploader: Uploader = async (target, file, onProgress) => {
    uploads.push(target.sha256);
    const response = await fetch(`${base}${target.url}`, { method: target.method, headers: target.headers, body: file });
    if (!response.ok) throw new Error(`upload ${response.status}`);
    onProgress(file.size);
  };
  return { base, apiBase: `${base}/api/share`, uploader, uploads };
}

async function demoFiles(): Promise<Map<string, Blob>> {
  return new Map([
    [DEMO_VIDEO_ID, new Blob([await readFile(join(publicDir, "motion.mp4"))], { type: "video/mp4" })],
    [DEMO_AUDIO_ID, new Blob([await readFile(join(publicDir, "pulse.wav"))], { type: "audio/wav" })],
  ]);
}

describe("sha256", () => {
  it("matches the standard digest in one call and in uneven chunks", async () => {
    const bytes = new Uint8Array(200_003).map((_, index) => (index * 31 + 7) & 0xff);
    const expected = createHash("sha256").update(bytes).digest("hex");
    const hash = new Sha256();
    for (let offset = 0; offset < bytes.length; offset += 4097) hash.update(bytes.subarray(offset, offset + 4097));
    expect(hash.hex()).toBe(expected);
    expect(new Sha256().hex()).toBe(createHash("sha256").digest("hex"));
    for (const length of [55, 56, 63, 64, 65, 119, 120]) {
      const slice = bytes.subarray(0, length);
      expect(new Sha256().update(slice).hex()).toBe(createHash("sha256").update(slice).digest("hex"));
    }
    // Streaming path (forced with a zero whole-file limit) agrees with WebCrypto.
    expect(await sha256Hex(new Blob([bytes]), undefined, 0)).toBe(expected);
    expect(await sha256Hex(new Blob([bytes]))).toBe(expected);
  });
});

describe("share manifest", () => {
  it("includes the chosen cuts, all their ancestors and only the media they use", () => {
    let { repo } = createDemoProject();
    const mainTimeline = head(repo, "main").timeline;
    const withExtraAsset = { ...mainTimeline, assets: { ...mainTimeline.assets, extra: { id: "extra", kind: "video" as const, duration: 1000, name: "outtake.mp4" } } };
    const extra = applyOp(withExtraAsset, { type: "addClip", clip: makeClip({ id: "late", trackId: "v1", assetId: "extra", start: 9000, inPoint: 0, duration: 500, volume: 1 }) });
    repo = commit(repo, extra, "Unshared experiment", "Editor A");
    repo = { ...repo, branches: { ...repo.branches, experiment: head(repo).id, main: repo.commits[head(repo).id]?.parents[0] ?? "" } };

    const commits = reachableCommits(repo, [DEMO_BRANCH]);
    expect(Object.values(commits).map((entry) => entry.message).sort()).toEqual([
      "Assemble three shots and a sound bed", "Bring the ending forward", "initial commit",
    ]);
    expect([...sharedAssets(commits).keys()].sort()).toEqual([DEMO_VIDEO_ID, DEMO_AUDIO_ID].sort());
    expect(sharedAssets(reachableCommits(repo, ["experiment"])).has("extra")).toBe(true);

    const media = new Map([[DEMO_VIDEO_ID, { sha256: DEMO_VIDEO_ID, size: 1, mimeType: "video/mp4" }], [DEMO_AUDIO_ID, { sha256: DEMO_AUDIO_ID, size: 1, mimeType: "audio/wav" }]]);
    const manifest = buildShareManifest({ repo, branches: ["main", DEMO_BRANCH], defaultBranch: "main", title: "  Motion study ", media });
    expect(manifest.title).toBe("Motion study");
    expect(Object.keys(manifest.repo.branches).sort()).toEqual([DEMO_BRANCH, "main"]);
    expect(Object.values(manifest.repo.commits).some((entry) => (entry as { message: string }).message === "Unshared experiment")).toBe(false);
    expect(() => buildShareManifest({ repo, branches: [], defaultBranch: "main", title: "", media })).toThrow(/at least one cut/);
    expect(() => buildShareManifest({ repo, branches: ["main"], defaultBranch: DEMO_BRANCH, title: "", media })).toThrow(/opening cut/);
  });
});

describe("publish and open a share", () => {
  it("shares the sample without uploading anything; viewers stream it from the site", async () => {
    const { apiBase, uploader, uploads } = await server();
    const { repo } = createDemoProject();
    const phases = new Set<PublishProgress["phase"]>();
    const shared = await publishShare({
      repo, branches: ["main", DEMO_BRANCH], defaultBranch: "main", title: "Motion study", existing: null,
      apiBase, uploader, readAsset: async () => { throw new Error("sample files must not be read"); },
      onProgress: (progress) => phases.add(progress.phase),
    });
    expect(uploads).toEqual([]);
    expect(shared.totalBytes).toBe(0);
    expect(sharesOnlySample(repo, ["main"])).toBe(true);

    const opened = await fetchShare(shared.id, fetch, apiBase);
    expect(opened.mediaUrls).toEqual({});
    const project = sharedProject(opened);
    expect(project.repo.currentBranch).toBe("main");
    expect(Object.keys(project.repo.commits)).toHaveLength(Object.keys(repo.commits).length);
    expect(project.repo.commits[project.repo.branches[DEMO_BRANCH] ?? ""]?.timeline.clips.ending?.start).toBe(4000);
    expect(project.history.base.clips.middle?.start).toBe(3000);
    expect(shareMediaUrls(opened, "/")).toEqual(new Map([[DEMO_VIDEO_ID, "/demo/motion.mp4"], [DEMO_AUDIO_ID, "/demo/pulse.wav"]]));

    installSharedProject(opened);
    expect(useVcsStore.getState().repo?.branches).toEqual(repo.branches);
    expect(useEditorStore.getState().timeline.clips.middle?.start).toBe(3000);
    expect(resolveAssetUrl(DEMO_VIDEO_ID)).toMatch(/demo\/motion\.mp4$/);
  });

  it("uploads your own footage once, however often the link is updated", async () => {
    const { apiBase, uploader, uploads } = await server();
    const footage = new Blob([await readFile(join(publicDir, "motion.mp4")), "edited"], { type: "video/mp4" });
    const base = { ...emptyTimeline("Interview"), assets: { own: { id: "own", kind: "video" as const, duration: 8000, name: "interview.mp4", mimeType: "video/mp4" } } };
    let repo = createRepo(base, "Editor");
    repo = commit(repo, applyOp(base, { type: "addClip", clip: makeClip({ id: "a", trackId: "v1", assetId: "own", start: 0, inPoint: 0, duration: 2000, volume: 1 }) }), "Rough cut", "Editor");
    const sha256 = createHash("sha256").update(new Uint8Array(await footage.arrayBuffer())).digest("hex");
    const phases = new Set<PublishProgress["phase"]>();
    const options = {
      repo, branches: ["main"], defaultBranch: "main", title: "Interview", apiBase, uploader,
      readAsset: async (id: string) => id === "own" ? footage : null,
      onProgress: (progress: PublishProgress) => phases.add(progress.phase),
    };
    expect(sharesOnlySample(repo, ["main"])).toBe(false);

    const first = await publishShare({ ...options, existing: null });
    expect(phases).toEqual(new Set(["reading", "uploading", "publishing"]));
    expect(uploads).toEqual([sha256]);
    expect(first.uploadedBytes).toBe(footage.size);
    const opened = await fetchShare(first.id, fetch, apiBase);
    expect(opened.expiresAt).toBeUndefined();
    const url = shareMediaUrls(opened).get("own");
    const ranged = await fetch(new URL(url ?? "", apiBase), { headers: { Range: "bytes=0-99" } });
    expect(ranged.status).toBe(206);

    uploads.length = 0;
    repo = commit(repo, applyOp(head(repo).timeline, { type: "trimClip", clipId: "a", duration: 1500 }), "Tighter", "Editor");
    const second = await publishShare({ ...options, repo, existing: first });
    expect(second.id).toBe(first.id);
    expect(second.uploadedBytes).toBe(0);
    expect(uploads).toEqual([]);
    expect(sharedProject(await fetchShare(first.id, fetch, apiBase)).history.base.clips.a?.duration).toBe(1500);
  });

  it("keeps the sample list in step with the files the site serves", async () => {
    for (const [sha, sample] of Object.entries(SAMPLE_MEDIA)) {
      const bytes = await readFile(join(publicDir, "..", sample.path));
      expect(bytes.byteLength).toBe(sample.size);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha);
    }
    expect(Object.keys(SAMPLE_MEDIA).sort()).toEqual([DEMO_AUDIO_ID, DEMO_VIDEO_ID].sort());
  });

  it("names the files that are not on this device instead of publishing a broken share", async () => {
    const { apiBase, uploader } = await server();
    const base = { ...emptyTimeline("Interview"), assets: { own: { id: "own", kind: "video" as const, duration: 8000, name: "interview.mp4" } } };
    await expect(publishShare({
      repo: createRepo(base, "Editor"), branches: ["main"], defaultBranch: "main", title: "Interview", existing: null,
      apiBase, uploader, readAsset: async () => null,
    })).rejects.toThrow(/interview\.mp4/);
  });

  it("refuses a share whose history is invalid", async () => {
    const { repo } = createDemoProject();
    const commits = { ...repo.commits, [head(repo).id]: { ...head(repo), parents: ["nowhere"] } };
    expect(() => sharedProject({
      id: "AbCdEf0123456789", updatedAt: 0, mediaUrls: {},
      manifest: { version: 1, title: "Broken", defaultBranch: "main", repo: { commits, branches: repo.branches }, media: {} },
    })).toThrow(/missing parent/);
  });

  it("reports a stopped or unknown share plainly", async () => {
    const { apiBase } = await server();
    await expect(fetchShare("AbCdEf0123456789", fetch, apiBase)).rejects.toThrow(/does not exist or was stopped/);
  });
});

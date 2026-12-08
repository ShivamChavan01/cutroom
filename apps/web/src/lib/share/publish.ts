import { SAMPLE_MEDIA, isSampleMedia, type BlobCheckResponse, type PublishResponse, type ShareMedia, type UploadTarget } from "../../../server/shareProtocol";
import { resolveAssetUrl } from "../assets";
import { readMedia } from "../media/opfs";
import type { Repo } from "../vcs";
import { workspaceKey } from "../workspace";
import { buildShareManifest, reachableCommits, sharedAssets } from "./manifest";
import { sha256Hex } from "./sha256";

/** The link this device created for the current workspace, and its key. */
export interface ShareOwnership {
  readonly id: string;
  readonly ownerToken: string;
}

const OWNERSHIP_KEY = "cutroom.share-owner";

export function readOwnership(storage: Pick<Storage, "getItem"> | null = safeLocalStorage()): ShareOwnership | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(workspaceKey(OWNERSHIP_KEY)) ?? "null");
    if (typeof value === "object" && value !== null && "id" in value && "ownerToken" in value &&
        typeof value.id === "string" && typeof value.ownerToken === "string") return { id: value.id, ownerToken: value.ownerToken };
  } catch { /* Treat unreadable ownership as no link. */ }
  return null;
}

export function writeOwnership(ownership: ShareOwnership | null, storage: Pick<Storage, "setItem" | "removeItem"> | null = safeLocalStorage()): void {
  try {
    if (ownership === null) storage?.removeItem(workspaceKey(OWNERSHIP_KEY));
    else storage?.setItem(workspaceKey(OWNERSHIP_KEY), JSON.stringify(ownership));
  } catch { /* The link still works; this device just cannot update it later. */ }
}

function safeLocalStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; }
  catch { return null; }
}

export function shareUrl(id: string, origin = location.origin, path = location.pathname): string {
  return `${origin}${path}?share=${encodeURIComponent(id)}`;
}

export type PublishPhase = "reading" | "uploading" | "publishing";

export interface PublishProgress {
  readonly phase: PublishPhase;
  readonly doneBytes: number;
  readonly totalBytes: number;
}

export type Uploader = (target: UploadTarget, file: Blob, onProgress: (sentBytes: number) => void, signal?: AbortSignal) => Promise<void>;

export interface PublishOptions {
  readonly repo: Repo;
  readonly branches: readonly string[];
  readonly defaultBranch: string;
  readonly title: string;
  readonly existing: ShareOwnership | null;
  readonly onProgress?: (progress: PublishProgress) => void;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
  readonly uploader?: Uploader;
  /** Where to find an asset's bytes on this device. */
  readonly readAsset?: (assetId: string) => Promise<Blob | null>;
  readonly apiBase?: string;
  /** Hosted servers ask for this before accepting new uploads or links. */
  readonly publishKey?: string;
}

export interface PublishResult extends ShareOwnership {
  readonly totalBytes: number;
  readonly uploadedBytes: number;
}

export class ShareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareError";
  }
}

/** Bytes for an asset: whatever the player is using, else this device's media store. */
export async function readLocalAsset(assetId: string): Promise<Blob | null> {
  const url = resolveAssetUrl(assetId);
  if (url !== undefined) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.blob();
    } catch { /* Fall through to the media store. */ }
  }
  return readMedia(assetId);
}

const xhrUploader: Uploader = (target, file, onProgress, signal) => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest();
  request.open(target.method, target.url);
  for (const [name, value] of Object.entries(target.headers)) request.setRequestHeader(name, value);
  request.upload.onprogress = (event) => onProgress(event.loaded);
  request.onload = () => request.status >= 200 && request.status < 300
    ? resolve()
    : reject(new ShareError(`A media upload failed (${request.status}). Publish again to resume.`));
  request.onerror = () => reject(new ShareError("A media upload was interrupted. Publish again to resume."));
  request.onabort = () => reject(new DOMException("Publishing was cancelled.", "AbortError"));
  signal?.addEventListener("abort", () => request.abort(), { once: true });
  request.send(file);
});

/** Hashes per Blob for this session, so republishing does not re-read files. */
const hashCache = new WeakMap<Blob, string>();

async function apiError(response: Response): Promise<ShareError> {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string") return new ShareError(body.error);
  } catch { /* Use the generic message. */ }
  return new ShareError(`The share server answered ${response.status}.`);
}

/**
 * Publish chosen cuts: upload only the media the server lacks, then store the
 * history. With `existing`, the same link is updated in place.
 */
export async function publishShare(options: PublishOptions): Promise<PublishResult> {
  const fetcher = options.fetcher ?? fetch;
  const uploader = options.uploader ?? xhrUploader;
  const readAsset = options.readAsset ?? readLocalAsset;
  const api = options.apiBase ?? "/api/share";
  const report = options.onProgress ?? (() => {});
  const keyHeader: Record<string, string> = options.publishKey ? { "X-Cutroom-Publish-Key": options.publishKey } : {};

  const assets = sharedAssets(reachableCommits(options.repo, options.branches));
  const files = new Map<string, Blob>();
  const missing: string[] = [];
  const media = new Map<string, ShareMedia>();
  for (const [id, asset] of assets) {
    // The sample's asset ids are the SHA-256 of files the site already serves.
    const sample = SAMPLE_MEDIA[id];
    if (sample !== undefined) { media.set(id, { sha256: id, size: sample.size, mimeType: sample.mimeType }); continue; }
    const file = await readAsset(id);
    if (file === null) missing.push(asset.name ?? id);
    else files.set(id, file);
  }
  if (missing.length > 0) {
    throw new ShareError(`These files are not on this device: ${missing.join(", ")}. Re-import them, or share fewer cuts.`);
  }

  const readTotal = [...files.values()].reduce((sum, file) => sum + file.size, 0);
  let readDone = 0;
  report({ phase: "reading", doneBytes: 0, totalBytes: readTotal });
  const blobs = new Map<string, Blob>();
  for (const [id, file] of files) {
    options.signal?.throwIfAborted();
    let sha256 = hashCache.get(file);
    if (sha256 === undefined) {
      const before = readDone;
      sha256 = await sha256Hex(file, (hashed) => report({ phase: "reading", doneBytes: before + hashed, totalBytes: readTotal }));
      hashCache.set(file, sha256);
    }
    readDone += file.size;
    const mimeType = assets.get(id)?.mimeType || file.type || "application/octet-stream";
    media.set(id, { sha256, size: file.size, mimeType });
    blobs.set(sha256, file);
  }

  const manifest = buildShareManifest({
    repo: options.repo, branches: options.branches, defaultBranch: options.defaultBranch, title: options.title, media,
  });
  const unique = [...new Map([...media.values()].map((entry) => [entry.sha256, entry])).values()]
    .filter((entry) => !isSampleMedia(entry.sha256));
  const totalBytes = unique.reduce((sum, entry) => sum + entry.size, 0);

  let uploads: readonly UploadTarget[] = [];
  if (unique.length > 0) {
    const check = await fetcher(`${api}/blobs`, {
      method: "POST", headers: { "Content-Type": "application/json", ...keyHeader }, body: JSON.stringify({ blobs: unique }), signal: options.signal ?? null,
    });
    if (!check.ok) throw await apiError(check);
    uploads = (await check.json() as BlobCheckResponse).uploads;
  }
  const uploadTotal = uploads.reduce((sum, target) => sum + (blobs.get(target.sha256)?.size ?? 0), 0);
  let uploaded = 0;
  report({ phase: "uploading", doneBytes: 0, totalBytes: uploadTotal });
  for (const target of uploads) {
    const file = blobs.get(target.sha256);
    if (file === undefined) throw new ShareError("The server asked for a file that is not part of this share.");
    const before = uploaded;
    await uploader(target, file, (sent) => report({ phase: "uploading", doneBytes: before + sent, totalBytes: uploadTotal }), options.signal);
    uploaded += file.size;
  }

  report({ phase: "publishing", doneBytes: uploadTotal, totalBytes: uploadTotal });
  const body = JSON.stringify(manifest);
  const send = (url: string, method: string, token?: string) => fetcher(url, {
    method, body, signal: options.signal ?? null,
    headers: { "Content-Type": "application/json", ...keyHeader, ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }) },
  });
  if (options.existing !== null) {
    const updated = await send(`${api}/${encodeURIComponent(options.existing.id)}`, "PUT", options.existing.ownerToken);
    if (updated.ok) return { ...options.existing, totalBytes, uploadedBytes: uploaded };
    // A stopped or foreign link falls through to a fresh one; anything else is a real failure.
    if (updated.status !== 404 && updated.status !== 403) throw await apiError(updated);
  }
  const created = await send(api, "POST");
  if (!created.ok) throw await apiError(created);
  const result = await created.json() as PublishResponse;
  if (result.ownerToken === undefined) throw new ShareError("The share server did not return an owner key.");
  return { id: result.id, ownerToken: result.ownerToken, totalBytes, uploadedBytes: uploaded };
}

export interface SharingStatus {
  readonly available: boolean;
  readonly keyRequired: boolean;
}

/** True when every file the chosen cuts use is the site's own sample footage. */
export function sharesOnlySample(repo: Repo, branches: readonly string[]): boolean {
  if (branches.length === 0) return false;
  try { return [...sharedAssets(reachableCommits(repo, branches)).keys()].every(isSampleMedia); }
  catch { return false; }
}

/** Whether this deployment has a share server that accepts publishing. */
export async function sharingStatus(fetcher: typeof fetch = fetch, apiBase = "/api/share"): Promise<SharingStatus> {
  try {
    const response = await fetcher(`${apiBase}/status`);
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return { available: false, keyRequired: false };
    const body = await response.json() as { enabled?: unknown; publishing?: unknown; keyRequired?: unknown };
    return { available: body.enabled === true && body.publishing === true, keyRequired: body.keyRequired === true };
  } catch { return { available: false, keyRequired: false }; }
}

const PUBLISH_KEY = "cutroom.share-publish-key";

/** The publish password, remembered on this device after a successful publish. */
export function readPublishKey(): string {
  try { return safeLocalStorage()?.getItem(PUBLISH_KEY) ?? ""; } catch { return ""; }
}

export function writePublishKey(value: string): void {
  try { safeLocalStorage()?.setItem(PUBLISH_KEY, value); } catch { /* Ask again next time. */ }
}

export async function stopSharing(ownership: ShareOwnership, fetcher: typeof fetch = fetch, apiBase = "/api/share"): Promise<void> {
  const response = await fetcher(`${apiBase}/${encodeURIComponent(ownership.id)}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${ownership.ownerToken}` },
  });
  if (!response.ok && response.status !== 404) throw await apiError(response);
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  SAMPLE_MEDIA,
  SAMPLE_SHARE_DAYS,
  SAMPLE_SHARE_PREFIX,
  SHA256_PATTERN,
  SHARE_ID_PATTERN,
  isSampleMedia,
  isSampleOnly,
  SHARE_MANIFEST_VERSION,
  type BlobCheckResponse,
  type OpenShareResponse,
  type PublishResponse,
  type ShareManifest,
  type ShareMedia,
  type UploadTarget,
} from "./shareProtocol.js";

/**
 * Share server: stores published projects and their media, and hands out
 * links to them. Storage sits behind `ShareStorage`, so the same handler runs
 * on local disk (free, for development and the local proof) or on an
 * S3-compatible bucket such as Cloudflare R2 or Backblaze B2.
 *
 * Anyone holding a share id can read that share. Changing or removing it
 * needs the owner token returned when the share was created.
 */

export interface StoredShare {
  readonly ownerHash: string;
  readonly manifest: ShareManifest;
  readonly bytes: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Sample shares stop opening after this time. */
  readonly expiresAt?: number;
}

export interface ShareStorage {
  /** Size of a stored file, or null when it is not stored. */
  blobSize(sha256: string): Promise<number | null>;
  /** Where the browser should PUT a missing file. */
  uploadTarget(sha256: string, size: number, mimeType: string): Promise<Omit<UploadTarget, "sha256">>;
  /** A URL the browser can stream with byte ranges. */
  downloadUrl(sha256: string, mimeType: string): Promise<string>;
  readShare(id: string): Promise<StoredShare | null>;
  writeShare(id: string, share: StoredShare): Promise<void>;
  deleteShare(id: string): Promise<void>;
}

/** Storage that receives and serves file bytes through this handler. */
export interface LocalBlobStorage extends ShareStorage {
  receiveBlob(sha256: string, size: number, body: AsyncIterable<Uint8Array>): Promise<void>;
  blobPath(sha256: string): string;
}

export interface ShareLimits {
  /** Largest single media file accepted. */
  readonly maxBlobBytes: number;
  /** Largest total media size of one share. */
  readonly maxShareBytes: number;
  /** Largest manifest (history JSON) accepted. */
  readonly maxManifestBytes: number;
}

export const DEFAULT_SHARE_LIMITS: ShareLimits = {
  maxBlobBytes: 4 * 1024 ** 3,
  maxShareBytes: 10 * 1024 ** 3,
  maxManifestBytes: 20 * 1024 ** 2,
};

/** Password-free sample shares hold history only, so they stay small. */
const MAX_SAMPLE_MANIFEST_BYTES = 512 * 1024;

export class ShareInputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ShareInputError";
  }
}

// ---------------------------------------------------------------------------
// Local disk storage
// ---------------------------------------------------------------------------

export function fileShareStorage(root: string, publicBase = "/api/share"): LocalBlobStorage {
  const blobs = join(root, "blobs");
  const shares = join(root, "shares");
  const blobPath = (sha256: string) => join(blobs, sha256);
  const sharePath = (id: string) => join(shares, `${id}.json`);
  return {
    blobPath,
    async blobSize(sha256) {
      try { return (await stat(blobPath(sha256))).size; }
      catch { return null; }
    },
    async uploadTarget(sha256, _size, mimeType) {
      return { url: `${publicBase}/blob/${sha256}`, method: "PUT", headers: { "Content-Type": mimeType } };
    },
    async downloadUrl(sha256, mimeType) {
      return `${publicBase}/blob/${sha256}?type=${encodeURIComponent(mimeType)}`;
    },
    async receiveBlob(sha256, size, body) {
      await mkdir(blobs, { recursive: true });
      const temporary = join(blobs, `${sha256}.${randomBytes(6).toString("hex")}.part`);
      const hash = createHash("sha256");
      let received = 0;
      const out = createWriteStream(temporary);
      try {
        for await (const chunk of body) {
          received += chunk.byteLength;
          if (received > size) throw new ShareInputError("The upload is larger than declared.", 413);
          hash.update(chunk);
          if (!out.write(chunk)) await new Promise<void>((resolve) => out.once("drain", resolve));
        }
        await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => error ? reject(error) : resolve()));
        if (received !== size) throw new ShareInputError("The upload ended before the whole file arrived.");
        if (hash.digest("hex") !== sha256) throw new ShareInputError("The uploaded bytes do not match their fingerprint.");
        await rename(temporary, blobPath(sha256));
      } catch (error) {
        out.destroy();
        await rm(temporary, { force: true });
        throw error;
      }
    },
    async readShare(id) {
      try { return JSON.parse(await readFile(sharePath(id), "utf8")) as StoredShare; }
      catch { return null; }
    },
    async writeShare(id, share) {
      await mkdir(shares, { recursive: true });
      const temporary = `${sharePath(id)}.${randomBytes(6).toString("hex")}.part`;
      await writeFile(temporary, JSON.stringify(share));
      await rename(temporary, sharePath(id));
    },
    async deleteShare(id) {
      await rm(sharePath(id), { force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MIME_PATTERN = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

function validMedia(value: unknown): value is ShareMedia {
  return isRecord(value) && typeof value.sha256 === "string" && SHA256_PATTERN.test(value.sha256) &&
    typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size >= 0 &&
    typeof value.mimeType === "string" && MIME_PATTERN.test(value.mimeType);
}

/** Structural checks. The viewer replays and validates every commit itself. */
export function parseManifest(value: unknown): ShareManifest {
  if (!isRecord(value) || value.version !== SHARE_MANIFEST_VERSION) throw new ShareInputError("Unsupported share format.");
  if (typeof value.title !== "string" || value.title.length > 200) throw new ShareInputError("The project title is missing or too long.");
  const repo = value.repo;
  if (!isRecord(repo) || !isRecord(repo.commits) || !isRecord(repo.branches)) throw new ShareInputError("The share has no version history.");
  const branches = Object.entries(repo.branches);
  if (branches.length === 0) throw new ShareInputError("Choose at least one cut to share.");
  for (const [name, head] of branches) {
    if (name.length === 0 || name.length > 200 || typeof head !== "string" || !isRecord(repo.commits[head])) {
      throw new ShareInputError(`Cut "${name}" points at a missing version.`);
    }
  }
  if (typeof value.defaultBranch !== "string" || !Object.hasOwn(repo.branches, value.defaultBranch)) {
    throw new ShareInputError("The share's opening cut is not one of its cuts.");
  }
  if (!isRecord(value.media) || !Object.values(value.media).every(validMedia)) throw new ShareInputError("The share lists invalid media.");
  return value as unknown as ShareManifest;
}

function uniqueBlobs(manifest: ShareManifest): ShareMedia[] {
  const seen = new Map<string, ShareMedia>();
  for (const media of Object.values(manifest.media)) {
    const existing = seen.get(media.sha256);
    if (existing !== undefined && existing.size !== media.size) throw new ShareInputError("One file is listed with two different sizes.");
    seen.set(media.sha256, media);
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage & { body?: unknown }, limit: number): Promise<unknown> {
  if (request.body !== undefined) {
    if (Buffer.isBuffer(request.body)) return JSON.parse(request.body.toString("utf8"));
    return typeof request.body === "string" ? JSON.parse(request.body) : request.body;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > limit) throw new ShareInputError("The request is too large.", 413);
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ShareInputError("The request body is not valid JSON."); }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function ownerMatches(request: IncomingMessage, share: StoredShare): boolean {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(hashToken(header.slice(7).trim()), "hex");
  const stored = Buffer.from(share.ownerHash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
}

function isLocalRequest(request: IncomingMessage): boolean {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "");
}

function publishKeyMatches(request: IncomingMessage, expected: string): boolean {
  const header = request.headers["x-cutroom-publish-key"];
  if (typeof header !== "string") return false;
  const given = Buffer.from(hashToken(header.trim()), "hex");
  return timingSafeEqual(given, Buffer.from(hashToken(expected), "hex"));
}

function hasLocalBlobs(storage: ShareStorage): storage is LocalBlobStorage {
  return "receiveBlob" in storage && "blobPath" in storage;
}

export interface ShareHandlerOptions {
  readonly limits?: Partial<ShareLimits>;
  /** Development: only this computer may publish. Viewing works from anywhere. */
  readonly localWritesOnly?: boolean;
  /** Hosted: creating shares and uploading media needs this password. */
  readonly publishKey?: string;
  readonly now?: () => number;
}

export function shareHandler(storage: ShareStorage, options: ShareHandlerOptions = {}) {
  const limits = { ...DEFAULT_SHARE_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;

  async function verifiedBytes(manifest: ShareManifest): Promise<number> {
    let total = 0;
    for (const blob of uniqueBlobs(manifest)) {
      if (isSampleMedia(blob.sha256)) {
        // Served by the site itself; nothing is stored for it.
        if (SAMPLE_MEDIA[blob.sha256]?.size !== blob.size) throw new ShareInputError("A sample file is listed with the wrong size.");
        continue;
      }
      const stored = await storage.blobSize(blob.sha256);
      if (stored === null) throw new ShareInputError("Some media has not finished uploading. Publish again to resume.", 409);
      if (stored !== blob.size) throw new ShareInputError("A stored file does not match its listed size.", 409);
      total += blob.size;
    }
    if (total > limits.maxShareBytes) throw new ShareInputError("This share is larger than the server allows.", 413);
    return total;
  }

  async function serveBlob(request: IncomingMessage, response: ServerResponse, local: LocalBlobStorage, sha256: string, url: URL) {
    const size = await local.blobSize(sha256);
    if (size === null) { send(response, 404, { error: "Media not found." }); return; }
    const type = url.searchParams.get("type");
    const headers: Record<string, string | number> = {
      "Accept-Ranges": "bytes",
      "Content-Type": type !== null && MIME_PATTERN.test(type) ? type : "application/octet-stream",
      // Content-addressed: the bytes behind this URL never change.
      "Cache-Control": "private, max-age=31536000, immutable",
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
    let start = 0, end = size - 1, status = 200;
    if (range !== null && size > 0) {
      const [, from = "", to = ""] = range;
      if (from === "" && to !== "") { start = Math.max(0, size - Number(to)); }
      else { start = Number(from); if (to !== "") end = Math.min(Number(to), size - 1); }
      if (start > end || start >= size) {
        response.writeHead(416, { "Content-Range": `bytes */${size}` });
        response.end();
        return;
      }
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = size === 0 ? 0 : end - start + 1;
    response.writeHead(status, headers);
    if (request.method === "HEAD" || size === 0) { response.end(); return; }
    createReadStream(local.blobPath(sha256), { start, end }).on("error", () => response.destroy()).pipe(response);
  }

  return async (request: IncomingMessage & { body?: unknown }, response: ServerResponse): Promise<void> => {
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://localhost"); }
    catch { send(response, 400, { error: "Invalid request URL." }); return; }
    const parts = url.pathname.replace(/^\/api\/share\/?/, "").split("/").filter(Boolean);
    const method = request.method ?? "GET";
    const writing = method !== "GET" && method !== "HEAD";
    if (writing && options.localWritesOnly && !isLocalRequest(request)) {
      send(response, 403, { error: "Publishing is available only on this computer." }); return;
    }
    const origin = request.headers.origin;
    if (writing && ((origin !== undefined && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) || request.headers["sec-fetch-site"] === "cross-site")) {
      send(response, 403, { error: "Cross-origin requests are not allowed." }); return;
    }

    try {
      // Lets the editor show Share only where a share server exists.
      if (parts[0] === "status" && parts.length === 1) {
        if (method !== "GET") { send(response, 405, { error: "Use GET." }); return; }
        send(response, 200, {
          enabled: true,
          publishing: !(options.localWritesOnly && !isLocalRequest(request)),
          keyRequired: options.publishKey !== undefined,
          sampleShareDays: SAMPLE_SHARE_DAYS,
        }); return;
      }
      // Media bytes on local storage: /api/share/blob/<sha256>
      if (parts[0] === "blob" && parts.length === 2) {
        const sha256 = parts[1] ?? "";
        if (!SHA256_PATTERN.test(sha256) || !hasLocalBlobs(storage)) { send(response, 404, { error: "Not found" }); return; }
        if (method === "GET" || method === "HEAD") { await serveBlob(request, response, storage, sha256, url); return; }
        if (method !== "PUT") { send(response, 405, { error: "Use GET or PUT." }); return; }
        const size = Number(request.headers["content-length"]);
        if (!Number.isSafeInteger(size) || size < 0) { send(response, 411, { error: "Send the file size." }); return; }
        if (size > limits.maxBlobBytes) { send(response, 413, { error: "This file is larger than the server allows." }); return; }
        if (await storage.blobSize(sha256) === size) {
          // Already stored: drain and acknowledge so retries stay cheap.
          for await (const _chunk of request) { /* discard */ }
          send(response, 200, { stored: true }); return;
        }
        await storage.receiveBlob(sha256, size, request);
        send(response, 201, { stored: true }); return;
      }

      // Uploads and links to your own footage need the publish password when
      // one is set. Sample-only links do not. Updating or stopping a link is
      // authorised by its owner token.
      const trusted = options.publishKey === undefined || publishKeyMatches(request, options.publishKey);
      if (method === "POST" && parts[0] === "blobs" && parts.length === 1 && !trusted) {
        send(response, 401, { error: "Sharing your own footage is invite-only during early access. Enter the publish password." }); return;
      }

      // Which files still need uploading: POST /api/share/blobs
      if (parts[0] === "blobs" && parts.length === 1) {
        if (method !== "POST") { send(response, 405, { error: "Use POST." }); return; }
        const body = await readJson(request, 1024 ** 2);
        if (!isRecord(body) || !Array.isArray(body.blobs) || body.blobs.length > 10_000 || !body.blobs.every(validMedia)) {
          throw new ShareInputError("List each file's fingerprint, size and type.");
        }
        const uploads: UploadTarget[] = [];
        let total = 0;
        for (const blob of body.blobs as ShareMedia[]) {
          if (blob.size > limits.maxBlobBytes) throw new ShareInputError("A file is larger than the server allows.", 413);
          total += blob.size;
          if (await storage.blobSize(blob.sha256) === blob.size) continue;
          uploads.push({ sha256: blob.sha256, ...await storage.uploadTarget(blob.sha256, blob.size, blob.mimeType) });
        }
        if (total > limits.maxShareBytes) throw new ShareInputError("This share is larger than the server allows.", 413);
        send(response, 200, { uploads } satisfies BlobCheckResponse); return;
      }

      // Create: POST /api/share
      if (parts.length === 0) {
        if (method !== "POST") { send(response, 405, { error: "Use POST." }); return; }
        const manifest = parseManifest(await readJson(request, trusted ? limits.maxManifestBytes : MAX_SAMPLE_MANIFEST_BYTES));
        const sample = isSampleOnly(manifest);
        if (!trusted && !sample) {
          send(response, 401, { error: "Sharing your own footage is invite-only during early access. Enter the publish password." }); return;
        }
        const bytes = await verifiedBytes(manifest);
        const ownerToken = randomBytes(24).toString("base64url");
        const at = now();
        // Sample links carry a recognisable prefix so storage can expire them;
        // every other id is random and never starts with it.
        let id = randomBytes(12).toString("base64url");
        if (!trusted) id = `${SAMPLE_SHARE_PREFIX}${id}`;
        else while (id.startsWith(SAMPLE_SHARE_PREFIX)) id = randomBytes(12).toString("base64url");
        await storage.writeShare(id, {
          ownerHash: hashToken(ownerToken), manifest, bytes, createdAt: at, updatedAt: at,
          ...(!trusted ? { expiresAt: at + SAMPLE_SHARE_DAYS * 86_400_000 } : {}),
        });
        send(response, 201, { id, ownerToken, bytes } satisfies PublishResponse); return;
      }

      // One share: /api/share/<id>
      const id = parts[0] ?? "";
      if (parts.length !== 1 || !SHARE_ID_PATTERN.test(id)) { send(response, 404, { error: "Not found" }); return; }
      const share = await storage.readShare(id);
      if (share === null) { send(response, 404, { error: "This share does not exist or was stopped." }); return; }
      if (share.expiresAt !== undefined && now() > share.expiresAt) {
        send(response, 404, { error: `This sample share has expired. Sample links last ${SAMPLE_SHARE_DAYS} days.` }); return;
      }

      if (method === "GET") {
        // Sample footage is served by the site; the editor resolves it locally.
        const mediaUrls: Record<string, string> = {};
        for (const media of Object.values(share.manifest.media)) {
          if (!isSampleMedia(media.sha256)) mediaUrls[media.sha256] ??= await storage.downloadUrl(media.sha256, media.mimeType);
        }
        send(response, 200, {
          id, manifest: share.manifest, updatedAt: share.updatedAt, mediaUrls,
          ...(share.expiresAt === undefined ? {} : { expiresAt: share.expiresAt }),
        } satisfies OpenShareResponse); return;
      }
      if (!ownerMatches(request, share)) { send(response, 403, { error: "Only the person who shared this project can change it." }); return; }
      if (method === "PUT") {
        const sampleShare = share.expiresAt !== undefined;
        const manifest = parseManifest(await readJson(request, sampleShare ? MAX_SAMPLE_MANIFEST_BYTES : limits.maxManifestBytes));
        // A sample link stays a sample link: it cannot start pointing at stored footage.
        if (sampleShare && !isSampleOnly(manifest)) {
          send(response, 401, { error: "A sample link can only share the sample. Create a new link with the publish password." }); return;
        }
        const bytes = await verifiedBytes(manifest);
        await storage.writeShare(id, { ...share, manifest, bytes, updatedAt: now() });
        send(response, 200, { id, bytes } satisfies PublishResponse); return;
      }
      if (method === "DELETE") {
        await storage.deleteShare(id);
        send(response, 200, { id, stopped: true }); return;
      }
      send(response, 405, { error: "Use GET, PUT or DELETE." });
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof ShareInputError) { send(response, error.status, { error: error.message }); return; }
      if (error instanceof SyntaxError) { send(response, 400, { error: "The request body is not valid JSON." }); return; }
      send(response, 500, { error: "The share server could not complete this request." });
    }
  };
}

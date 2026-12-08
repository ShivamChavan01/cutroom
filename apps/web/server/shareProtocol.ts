/**
 * Wire format shared by the browser and the share server. No Node or DOM
 * imports: both sides compile this file.
 *
 * A share is an immutable snapshot of chosen branches: every commit those
 * branches can reach, plus the media files those commits use. Media is
 * addressed by the SHA-256 of its bytes, so a file is uploaded once no matter
 * how many commits, shares or republishes use it.
 */

export const SHARE_MANIFEST_VERSION = 1;

export interface ShareMedia {
  /** Full lowercase hex SHA-256 of the file bytes. */
  readonly sha256: string;
  readonly size: number;
  readonly mimeType: string;
}

export interface ShareManifest {
  readonly version: typeof SHARE_MANIFEST_VERSION;
  readonly title: string;
  /** Branch the viewer opens on. Always a key of `repo.branches`. */
  readonly defaultBranch: string;
  readonly repo: {
    /** Commit snapshots as the editor stores them (validated by the viewer). */
    readonly commits: Readonly<Record<string, unknown>>;
    readonly branches: Readonly<Record<string, string>>;
  };
  /** Timeline asset id → stored file. Every asset id used by a shared commit. */
  readonly media: Readonly<Record<string, ShareMedia>>;
}

export interface BlobCheckRequest {
  readonly blobs: readonly { readonly sha256: string; readonly size: number; readonly mimeType: string }[];
}

export interface UploadTarget {
  readonly sha256: string;
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Readonly<Record<string, string>>;
}

export interface BlobCheckResponse {
  /** Only the files the server does not have yet. */
  readonly uploads: readonly UploadTarget[];
}

export interface PublishResponse {
  readonly id: string;
  /** Returned once, on create. Needed to update or stop the share. */
  readonly ownerToken?: string;
  readonly bytes: number;
}

export interface OpenShareResponse {
  readonly id: string;
  readonly manifest: ShareManifest;
  readonly updatedAt: number;
  /** Sample shares expire; others last until stopped. */
  readonly expiresAt?: number;
  /** sha256 → URL the browser can stream (supports byte ranges). */
  readonly mediaUrls: Readonly<Record<string, string>>;
}

/**
 * The guided sample's footage, served by the site itself. A share whose media
 * is only these files uploads nothing, streams from the site, needs no
 * publish password and expires after SAMPLE_SHARE_DAYS.
 */
export const SAMPLE_MEDIA: Readonly<Record<string, { readonly path: string; readonly size: number; readonly mimeType: string }>> = {
  "9f31ed8bd64347bef05d05bca7a8c6eab585c0d7cdf0d55f9fc6ae577f400d99": { path: "demo/motion.mp4", size: 109682, mimeType: "video/mp4" },
  "8bc2e33bfa5e8c6907cf769f9f333c5151cd6cfcc8abcbaf37798008268e2c32": { path: "demo/pulse.wav", size: 256078, mimeType: "audio/wav" },
};
export const SAMPLE_SHARE_DAYS = 7;
/** Sample share ids start with this, so storage can expire them by prefix. */
export const SAMPLE_SHARE_PREFIX = "demo";

export function isSampleMedia(sha256: string): boolean {
  return Object.hasOwn(SAMPLE_MEDIA, sha256);
}

export function isSampleOnly(manifest: Pick<ShareManifest, "media">): boolean {
  return Object.values(manifest.media).every((media) => isSampleMedia(media.sha256));
}

export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

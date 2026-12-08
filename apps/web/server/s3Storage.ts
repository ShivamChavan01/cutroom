import { createHash, createHmac } from "node:crypto";
import type { ShareStorage, StoredShare } from "./share.js";
import { SAMPLE_SHARE_PREFIX } from "./shareProtocol.js";

/**
 * Share storage on any S3-compatible bucket (Backblaze B2, Cloudflare R2,
 * AWS S3). Requests are signed with AWS Signature Version 4 using Node's
 * crypto only, so no SDK is bundled into the function.
 *
 * Layout: `blobs/<sha256>` holds media, `shares/<id>.json` holds a share.
 * The browser uploads and streams media directly with short-lived presigned
 * URLs; only the small share records pass through the server.
 */

export interface S3Config {
  /** e.g. https://s3.us-east-005.backblazeb2.com */
  readonly endpoint: string;
  /** e.g. us-east-005 */
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** How long an upload link stays valid. */
  readonly uploadExpiresSeconds?: number;
  /** How long a playback link stays valid. A viewer reload fetches fresh ones. */
  readonly downloadExpiresSeconds?: number;
}

const UNSIGNED = "UNSIGNED-PAYLOAD";
const EMPTY_SHA256 = createHash("sha256").digest("hex");

/** RFC 3986 encoding, as SigV4 requires. */
export function uriEncode(value: string, keepSlash = false): string {
  const encoded = encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? encoded.replace(/%2F/g, "/") : encoded;
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stamp(date: Date): { amzDate: string; day: string } {
  const amzDate = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { amzDate, day: amzDate.slice(0, 8) };
}

function signingKey(secret: string, day: string, region: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
}

function canonicalQuery(query: Readonly<Record<string, string>>): string {
  return Object.keys(query).sort().map((key) => `${uriEncode(key)}=${uriEncode(query[key] ?? "")}`).join("&");
}

export interface SignInput {
  readonly method: string;
  readonly host: string;
  /** Already-encoded absolute path, e.g. /bucket/blobs/abc */
  readonly path: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly date: Date;
}

/** Query-string signed URL (presigned), host as the only signed header. */
export function presign(input: SignInput & { readonly expiresSeconds: number; readonly query?: Readonly<Record<string, string>> }, protocol = "https:"): string {
  const { amzDate, day } = stamp(input.date);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const query: Record<string, string> = {
    ...input.query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${input.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(input.expiresSeconds),
    "X-Amz-SignedHeaders": "host",
  };
  const canonical = [input.method, input.path, canonicalQuery(query), `host:${input.host}\n`, "host", UNSIGNED].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signature = hmac(signingKey(input.secretAccessKey, day, input.region), toSign).toString("hex");
  return `${protocol}//${input.host}${input.path}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}

/** Header-signed request headers (Authorization), for server-side calls. */
export function signHeaders(input: SignInput & { readonly payloadHash: string; readonly headers?: Readonly<Record<string, string>> }): Record<string, string> {
  const { amzDate, day } = stamp(input.date);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value.trim()])),
    host: input.host,
    "x-amz-content-sha256": input.payloadHash,
    "x-amz-date": amzDate,
  };
  const names = Object.keys(headers).sort();
  const canonical = [input.method, input.path, "", names.map((name) => `${name}:${headers[name]}\n`).join(""), names.join(";"), input.payloadHash].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signature = hmac(signingKey(input.secretAccessKey, day, input.region), toSign).toString("hex");
  const { host: _host, ...rest } = headers;
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

export function s3ShareStorage(config: S3Config, fetcher: typeof fetch = fetch, now: () => Date = () => new Date()): ShareStorage {
  const endpoint = new URL(config.endpoint);
  const host = endpoint.host;
  const objectPath = (key: string) => `/${uriEncode(config.bucket)}/${uriEncode(key, true)}`;
  const base = { host, region: config.region, accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey };
  // Sample shares live under their own prefix so a bucket lifecycle rule can expire them.
  const shareKey = (id: string) => id.startsWith(SAMPLE_SHARE_PREFIX) ? `sample-shares/${id}.json` : `shares/${id}.json`;

  async function request(method: string, key: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
    const path = objectPath(key);
    const payloadHash = body === undefined ? EMPTY_SHA256 : sha256(body);
    const signed = signHeaders({ ...base, method, path, date: now(), payloadHash, headers });
    return fetcher(`${endpoint.protocol}//${host}${path}`, { method, headers: signed, ...(body === undefined ? {} : { body }) });
  }

  async function failure(action: string, response: Response): Promise<Error> {
    const text = await response.text().catch(() => "");
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
    return new Error(`Storage ${action} failed (${response.status}${code ? ` ${code}` : ""}).`);
  }

  return {
    async blobSize(sha256Hex) {
      const response = await request("HEAD", `blobs/${sha256Hex}`);
      if (response.status === 404) return null;
      if (!response.ok) throw await failure("lookup", response);
      return Number(response.headers.get("content-length"));
    },
    async uploadTarget(sha256Hex, _size, mimeType) {
      const url = presign({ ...base, method: "PUT", path: objectPath(`blobs/${sha256Hex}`), date: now(), expiresSeconds: config.uploadExpiresSeconds ?? 3600 }, endpoint.protocol);
      return { url, method: "PUT", headers: { "Content-Type": mimeType } };
    },
    async downloadUrl(sha256Hex, mimeType) {
      return presign({
        ...base, method: "GET", path: objectPath(`blobs/${sha256Hex}`), date: now(),
        expiresSeconds: config.downloadExpiresSeconds ?? 12 * 3600,
        query: { "response-content-type": mimeType },
      }, endpoint.protocol);
    },
    async readShare(id) {
      const response = await request("GET", shareKey(id));
      if (response.status === 404) return null;
      if (!response.ok) throw await failure("read", response);
      return await response.json() as StoredShare;
    },
    async writeShare(id, share) {
      const response = await request("PUT", shareKey(id), JSON.stringify(share), { "content-type": "application/json" });
      if (!response.ok) throw await failure("write", response);
    },
    async deleteShare(id) {
      const response = await request("DELETE", shareKey(id));
      if (!response.ok && response.status !== 404) throw await failure("delete", response);
    },
  };
}

/** Storage from server environment variables, or null when none is configured. */
export function s3ConfigFromEnv(env: Readonly<Record<string, string | undefined>>): S3Config | null {
  const endpoint = env.SHARE_S3_ENDPOINT?.trim();
  const bucket = env.SHARE_S3_BUCKET?.trim();
  const accessKeyId = env.SHARE_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.SHARE_S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  // B2 and R2 endpoints name their region in the host: s3.<region>.backblazeb2.com
  const region = env.SHARE_S3_REGION?.trim() || /^s3\.([a-z0-9-]+)\./.exec(new URL(endpoint).host)?.[1] || "us-east-1";
  return { endpoint, region, bucket, accessKeyId, secretAccessKey };
}

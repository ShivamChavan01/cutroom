import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileShareStorage, shareHandler, type ShareLimits } from "./share";
import type { BlobCheckResponse, OpenShareResponse, PublishResponse, ShareManifest } from "./shareProtocol";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function server(limits: Partial<ShareLimits> = {}) {
  const root = await mkdtemp(join(tmpdir(), "cutroom-share-"));
  const handler = shareHandler(fileShareStorage(root), { limits, localWritesOnly: true });
  const app = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve, reject) => { app.closeAllConnections(); app.close((error) => error ? reject(error) : resolve()); });
    await rm(root, { recursive: true, force: true });
  });
  const address = app.address();
  if (address === null || typeof address === "string") throw new Error("No listener");
  const base = `http://127.0.0.1:${address.port}`;
  return { base, root, api: (path: string, init?: RequestInit) => fetch(`${base}/api/share${path}`, init) };
}

const DEMO_VIDEO = "9f31ed8bd64347bef05d05bca7a8c6eab585c0d7cdf0d55f9fc6ae577f400d99";
const bytes = new TextEncoder().encode("pretend this is a video file");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const media = { sha256, size: bytes.byteLength, mimeType: "video/mp4" };

function manifest(overrides: Partial<ShareManifest> = {}): ShareManifest {
  return {
    version: 1,
    title: "Motion study",
    defaultBranch: "main",
    repo: { commits: { c0: { id: "c0" }, c1: { id: "c1" } }, branches: { main: "c1", alternate: "c0" } },
    media: { clipAsset: media },
    ...overrides,
  };
}

const json = (body: unknown, extra: Record<string, string> = {}): RequestInit => ({
  method: "POST", headers: { "Content-Type": "application/json", ...extra }, body: JSON.stringify(body),
});

async function upload(api: (path: string, init?: RequestInit) => Promise<Response>, base: string) {
  const check = await (await api("/blobs", json({ blobs: [media] }))).json() as BlobCheckResponse;
  for (const target of check.uploads) {
    const put = await fetch(`${base}${target.url}`, { method: target.method, headers: target.headers, body: bytes });
    expect(put.status).toBe(201);
  }
  return check;
}

describe("share server", () => {
  it("publishes a project, then serves it and its media to anyone with the link", async () => {
    const { api, base } = await server();
    expect((await upload(api, base)).uploads).toHaveLength(1);

    const created = await api("", json(manifest()));
    expect(created.status).toBe(201);
    const { id, ownerToken, bytes: total } = await created.json() as PublishResponse;
    expect(id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(ownerToken).toBeTruthy();
    expect(total).toBe(bytes.byteLength);

    const opened = await (await api(`/${id}`)).json() as OpenShareResponse;
    expect(opened.manifest.repo.branches).toEqual({ main: "c1", alternate: "c0" });
    const mediaUrl = opened.mediaUrls[sha256];
    expect(mediaUrl).toBeDefined();
    const whole = await fetch(`${base}${mediaUrl}`);
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);
  });

  it("serves byte ranges so the player can seek", async () => {
    const { api, base } = await server();
    await upload(api, base);
    const ranged = await fetch(`${base}/api/share/blob/${sha256}`, { headers: { Range: "bytes=8-11" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe(`bytes 8-11/${bytes.byteLength}`);
    expect(await ranged.text()).toBe("this");
    const tail = await fetch(`${base}/api/share/blob/${sha256}`, { headers: { Range: "bytes=-4" } });
    expect(await tail.text()).toBe("file");
    const outside = await fetch(`${base}/api/share/blob/${sha256}`, { headers: { Range: "bytes=999-" } });
    expect(outside.status).toBe(416);
  });

  it("uploads each file once, however many times the project is published", async () => {
    const { api, base } = await server();
    await upload(api, base);
    const again = await (await api("/blobs", json({ blobs: [media] }))).json() as BlobCheckResponse;
    expect(again.uploads).toEqual([]);
  });

  it("rejects bytes that do not match their fingerprint and keeps nothing", async () => {
    const { api, base, root } = await server();
    const forged = new TextEncoder().encode("different bytes, same length!");
    const put = await fetch(`${base}/api/share/blob/${sha256}`, { method: "PUT", body: forged.slice(0, bytes.byteLength) });
    expect(put.status).toBe(400);
    expect((await readdir(join(root, "blobs"))).length).toBe(0);
    expect((await api("", json(manifest()))).status).toBe(409);
  });

  it("refuses to publish until every listed file has arrived", async () => {
    const { api } = await server();
    const response = await api("", json(manifest()));
    expect(response.status).toBe(409);
    expect((await response.json() as { error: string }).error).toMatch(/not finished uploading/);
  });

  it("lets only the owner update or stop a share, keeping the same link", async () => {
    const { api, base } = await server();
    await upload(api, base);
    const { id, ownerToken } = await (await api("", json(manifest()))).json() as PublishResponse;
    const update = (token: string) => api(`/${id}`, { ...json(manifest({ title: "Motion study v2" })), method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } });

    expect((await update("not-the-token")).status).toBe(403);
    expect((await update(ownerToken ?? "")).status).toBe(200);
    expect((await (await api(`/${id}`)).json() as OpenShareResponse).manifest.title).toBe("Motion study v2");

    expect((await api(`/${id}`, { method: "DELETE" })).status).toBe(403);
    expect((await api(`/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${ownerToken}` } })).status).toBe(200);
    expect((await api(`/${id}`)).status).toBe(404);
  });

  it("rejects malformed shares and oversized files", async () => {
    const { api, base } = await server({ maxBlobBytes: 4 });
    expect((await api("", json(manifest({ defaultBranch: "missing" })))).status).toBe(400);
    expect((await api("", json({ ...manifest(), version: 2 }))).status).toBe(400);
    expect((await api("/blobs", json({ blobs: [media] }))).status).toBe(413);
    expect((await fetch(`${base}/api/share/blob/${sha256}`, { method: "PUT", body: bytes })).status).toBe(413);
    expect((await api("/not-an-id")).status).toBe(404);
  });

  it("reports that sharing is available", async () => {
    const { api } = await server();
    expect(await (await api("/status")).json()).toEqual({ enabled: true, publishing: true, keyRequired: false, sampleShareDays: 7 });
  });

  it("requires the publish password to upload or create, but not to view", async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-share-key-"));
    const handler = shareHandler(fileShareStorage(root), { publishKey: "open sesame" });
    const app = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await new Promise<void>((resolve) => { app.closeAllConnections(); app.close(() => resolve()); }); await rm(root, { recursive: true, force: true }); });
    const address = app.address();
    if (address === null || typeof address === "string") throw new Error("No listener");
    const base = `http://127.0.0.1:${address.port}/api/share`;
    expect(await (await fetch(`${base}/status`)).json()).toMatchObject({ keyRequired: true });
    expect((await fetch(`${base}/blobs`, json({ blobs: [media] }))).status).toBe(401);
    expect((await fetch(`${base}/blobs`, json({ blobs: [media] }, { "X-Cutroom-Publish-Key": "wrong" }))).status).toBe(401);
    expect((await fetch(`${base}/blobs`, json({ blobs: [media] }, { "X-Cutroom-Publish-Key": "open sesame" }))).status).toBe(200);
    expect((await fetch(`${base}`, json(manifest()))).status).toBe(401);
    expect((await fetch(`${base}/AbCdEf0123456789`)).status).toBe(404);
  });

  it("lets anyone share the sample without the password, as an expiring link", async () => {
    const root = await mkdtemp(join(tmpdir(), "cutroom-share-sample-"));
    let clock = Date.UTC(2026, 11, 9);
    const handler = shareHandler(fileShareStorage(root), { publishKey: "open sesame", now: () => clock });
    const app = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await new Promise<void>((resolve) => { app.closeAllConnections(); app.close(() => resolve()); }); await rm(root, { recursive: true, force: true }); });
    const address = app.address();
    if (address === null || typeof address === "string") throw new Error("No listener");
    const base = `http://127.0.0.1:${address.port}/api/share`;
    const sample = manifest({ media: {
      [DEMO_VIDEO]: { sha256: DEMO_VIDEO, size: 109682, mimeType: "video/mp4" },
    } });

    const created = await fetch(base, json(sample));
    expect(created.status).toBe(201);
    const { id, ownerToken } = await created.json() as PublishResponse;
    expect(id.startsWith("demo")).toBe(true);
    const opened = await (await fetch(`${base}/${id}`)).json() as OpenShareResponse;
    expect(opened.mediaUrls).toEqual({});
    expect(opened.expiresAt).toBe(clock + 7 * 86_400_000);

    // Own footage still needs the password, on create and when updating a sample link.
    expect((await fetch(base, json(manifest()))).status).toBe(401);
    expect((await fetch(`${base}/${id}`, { ...json(manifest()), method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` } })).status).toBe(401);
    // A wrong sample size is refused rather than trusted.
    expect((await fetch(base, json(manifest({ media: { v: { sha256: DEMO_VIDEO, size: 5, mimeType: "video/mp4" } } })))).status).toBe(400);

    // With the password, a sample link is permanent.
    const owned = await (await fetch(base, json(sample, { "X-Cutroom-Publish-Key": "open sesame" }))).json() as PublishResponse;
    expect(owned.id.startsWith("demo")).toBe(false);

    clock += 8 * 86_400_000;
    expect((await fetch(`${base}/${owned.id}`)).status).toBe(200);
    const expired = await fetch(`${base}/${id}`);
    expect(expired.status).toBe(404);
    expect((await expired.json() as { error: string }).error).toMatch(/expired/);
  });

  it("refuses cross-origin writes", async () => {
    const { api } = await server();
    const response = await api("/blobs", json({ blobs: [media] }, { Origin: "https://evil.example" }));
    expect(response.status).toBe(403);
  });
});

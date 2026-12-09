import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Sharing, end to end in real Chrome against the local share server:
 *   1. The owner publishes the two-cut sample from the Share menu.
 *   2. A completely fresh browser profile opens the link, plays footage
 *      streamed from the server, browses history and compares both cuts.
 *   3. The viewer's personal workspace stays empty and untouched.
 *   4. Republishing keeps the same link and uploads no footage again.
 *   5. Optional (TEST_VIDEO_A): real imported footage is shared from the
 *      personal workspace and plays on the other side.
 *   6. Stopping the share makes the link fail for viewers.
 */
const target = process.env.EDITOR_URL ?? "http://127.0.0.1:5186";
assert.ok(["localhost", "127.0.0.1"].includes(new URL(target).hostname));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const output = process.env.QA_OUTPUT_DIR ?? `.gstack/sharing-${new Date().toISOString().slice(0, 10)}`;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const results = {};

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: target });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, page };
}

/** Poll an async in-page predicate until it resolves truthy. */
async function until(page, predicate, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.evaluate(predicate)) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`Browser condition timed out: ${predicate}`);
}

const hydrated = (page) => until(page, async () => (await import("/src/lib/persistence/persistenceStore.ts")).usePersistenceStore.getState().hydrated);

async function publishFromMenu(page, label) {
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Share this project" });
  const password = dialog.getByLabel("Publish password");
  const askedForPassword = await dialog.getByText("Sharing your own footage is invite-only").count() > 0;
  if (process.env.SHARE_PUBLISH_KEY && askedForPassword) await password.fill(process.env.SHARE_PUBLISH_KEY);
  await dialog.getByRole("button", { name: label }).click();
  await dialog.getByRole("status").filter({ hasText: "Published." }).waitFor({ timeout: 120000 });
  const link = await dialog.getByLabel("Share link").inputValue();
  const notice = await dialog.getByRole("status").filter({ hasText: "Published." }).textContent();
  return { dialog, link, notice, askedForPassword };
}

async function viewerPlays(page) {
  // Media must come from the share server, not from this (fresh) device.
  const urls = await page.evaluate(async () => [...(await import("/src/lib/assets.ts")).useAssetUrls.getState().values()]);
  assert.ok(urls.length > 0 && urls.every((url) => url.startsWith("/api/share/blob/") || url.startsWith("https://") || url.startsWith("/demo/")), `media streams from the share server: ${urls}`);
  await page.evaluate(async () => (await import("/src/store.ts")).useEditorStore.getState().play());
  await until(page, () => [...document.querySelectorAll("video")].some((video) => video.readyState >= 2 && video.videoWidth > 0 && !video.error && video.currentTime > 0.2));
  await page.evaluate(async () => (await import("/src/store.ts")).useEditorStore.getState().pause());
}

const owner = await newPage();
try {
  // 1. Publish the sample's two cuts.
  await owner.page.goto(`${target}/?demo=1`);
  await hydrated(owner.page);
  const first = await publishFromMenu(owner.page, "Create link");
  assert.match(first.link, /\?share=demo[A-Za-z0-9_-]{16}$/);
  results.link = first.link;
  results.firstPublish = first.notice;
  // Anyone can share the sample: no password, nothing uploaded.
  assert.equal(first.askedForPassword, false);
  assert.match(first.notice, /nothing was uploaded/);
  await owner.page.screenshot({ path: path.join(output, "1-owner-share-menu.png") });

  // 2. A fresh profile opens the link.
  const viewer = await newPage();
  await viewer.page.goto(first.link);
  await hydrated(viewer.page);
  await viewer.page.getByRole("complementary", { name: "Shared project" }).getByText("Motion study").waitFor();
  const opened = await viewer.page.evaluate(async () => {
    const vcs = (await import("/src/vcsStore.ts")).useVcsStore.getState();
    const editor = (await import("/src/store.ts")).useEditorStore.getState();
    return { branches: Object.keys(vcs.repo.branches).sort(), commits: Object.keys(vcs.repo.commits).length, middle: editor.timeline.clips.middle?.start };
  });
  assert.deepEqual(opened.branches, ["alternate", "main"]);
  assert.equal(opened.commits, 4);
  assert.equal(opened.middle, 3000);
  results.viewerOpened = opened;
  await viewerPlays(viewer.page);
  await viewer.page.getByRole("button", { name: "Open version history" }).click();
  await viewer.page.locator(".vcs-commit-title", { hasText: "Give the middle shot more breathing room" }).first().waitFor();
  await viewer.page.screenshot({ path: path.join(output, "2-viewer-history.png") });

  // Compare the two cuts through the Versions panel.
  await viewer.page.getByText("Compare other versions").click();
  await viewer.page.getByLabel("Compare from").selectOption({ label: "Cut · main" });
  await viewer.page.getByLabel("Compare to").selectOption({ label: "Cut · alternate" });
  await viewer.page.getByRole("button", { name: "Compare", exact: true }).click();
  const diff = await viewer.page.evaluate(async () => {
    const overlay = (await import("/src/vcsStore.ts")).useVcsStore.getState().diffOverlay;
    return overlay === null ? null : { moved: overlay.diff.changed?.map?.((entry) => entry.id ?? entry.clipId) ?? null, target: overlay.target.clips.ending.start, base: overlay.base.clips.middle.start };
  });
  assert.ok(diff !== null, "comparison opened");
  assert.equal(diff.target, 4000);
  assert.equal(diff.base, 3000);
  results.comparison = diff;
  await viewer.page.screenshot({ path: path.join(output, "3-viewer-compare.png") });

  // Switching to the other cut plays its timing.
  await viewer.page.evaluate(async () => (await import("/src/vcsStore.ts")).useVcsStore.getState().checkoutBranch("alternate"));
  assert.equal(await viewer.page.evaluate(async () => (await import("/src/store.ts")).useEditorStore.getState().timeline.clips.ending.start), 4000);

  // 3. The viewer's own workspace is untouched by opening a share.
  await viewer.page.goto(`${target}/`);
  await hydrated(viewer.page);
  const personal = await viewer.page.evaluate(async () => {
    const vcs = (await import("/src/vcsStore.ts")).useVcsStore.getState();
    const editor = (await import("/src/store.ts")).useEditorStore.getState();
    return { commits: Object.keys(vcs.repo.commits).length, clips: Object.keys(editor.timeline.clips).length };
  });
  assert.deepEqual(personal, { commits: 1, clips: 0 });
  results.viewerPersonalWorkspace = personal;
  await viewer.context.close();

  // 4. Republish: same link, nothing uploaded again.
  await owner.page.keyboard.press("Escape");
  const second = await publishFromMenu(owner.page, "Update link");
  assert.equal(second.link, first.link);
  assert.match(second.notice, /No new footage to upload|nothing was uploaded/);
  results.republish = second.notice;

  // 5. Real footage from the personal workspace.
  if (process.env.TEST_VIDEO_A) {
    const personalOwner = await newPage();
    await personalOwner.page.goto(`${target}/`);
    await hydrated(personalOwner.page);
    await personalOwner.page.locator('header input[type="file"]').first().setInputFiles(process.env.TEST_VIDEO_A);
    await until(personalOwner.page, async () => Object.keys((await import("/src/store.ts")).useEditorStore.getState().timeline.clips).length === 1);
    await personalOwner.page.evaluate(async () => (await import("/src/vcsStore.ts")).useVcsStore.getState().commitCurrent("Imported footage"));
    const started = Date.now();
    const real = await publishFromMenu(personalOwner.page, "Create link");
    // Own footage is invite-only when the server has a publish password.
    if (process.env.SHARE_PUBLISH_KEY) assert.equal(real.askedForPassword, true);
    results.realFootage = { notice: real.notice, publishMs: Date.now() - started };
    const realViewer = await newPage();
    await realViewer.page.goto(real.link);
    await hydrated(realViewer.page);
    await viewerPlays(realViewer.page);
    await realViewer.page.screenshot({ path: path.join(output, "4-real-footage-viewer.png") });
    await realViewer.context.close();
    await personalOwner.context.close();
  }

  // 6. Stop sharing: the link no longer opens.
  // Stopping asks inside the panel; a native confirm would be a regression.
  owner.page.once("dialog", (dialog) => { errors.push(`native dialog: ${dialog.message()}`); void dialog.dismiss(); });
  await second.dialog.getByRole("button", { name: "Stop sharing" }).click();
  await second.dialog.getByRole("group", { name: "Stop sharing this project?" }).getByRole("button", { name: "Stop sharing" }).click();
  await second.dialog.getByText("Sharing stopped.").waitFor();
  const stopped = await newPage();
  await stopped.page.goto(first.link);
  await hydrated(stopped.page);
  await stopped.page.getByText("This shared project could not be opened.").waitFor();
  await stopped.page.screenshot({ path: path.join(output, "5-stopped-link.png") });
  await stopped.context.close();
  results.stopped = true;

  assert.deepEqual(errors, []);
  await writeFile(path.join(output, "results.json"), JSON.stringify({ ...results, errors }, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log("PASS publish, fresh-profile playback, history, compare, republish and stop sharing");
} finally {
  await browser.close();
}

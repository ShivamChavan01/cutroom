import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Sharing on a deployed site, through the visible interface only (the
 * production build exposes no source modules):
 *   1. A visitor shares the guided sample: no password, nothing uploaded.
 *   2. A fresh profile opens the link, plays it, sees history and compares.
 *   3. With TEST_VIDEO_A and SHARE_PUBLISH_KEY, real footage is imported,
 *      saved as a version, shared with the password and played elsewhere.
 *   4. Stopped links stop opening.
 *
 * EDITOR_URL=https://cutroom-editor.vercel.app SHARE_PUBLISH_KEY=... \
 * TEST_VIDEO_A=/path/clip.mp4 node scripts/verify-sharing-live.mjs
 */
const target = (process.env.EDITOR_URL ?? "https://cutroom-editor.vercel.app").replace(/\/$/, "");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const output = process.env.QA_OUTPUT_DIR ?? `.gstack/sharing-live-${new Date().toISOString().slice(0, 10)}`;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const results = {};

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, page };
}

async function share(page, { password } = {}) {
  await page.getByRole("button", { name: "Share", exact: true }).click({ timeout: 30000 });
  const dialog = page.getByRole("dialog", { name: "Share this project" });
  const field = dialog.getByLabel("Publish password");
  const askedForPassword = await dialog.getByText("Sharing your own footage is invite-only").count() > 0;
  if (askedForPassword && password) await field.fill(password);
  await dialog.getByRole("button", { name: /Create link|Update link/ }).click();
  const status = dialog.getByRole("status").filter({ hasText: "Published." });
  await status.waitFor({ timeout: 180000 });
  return { dialog, askedForPassword, notice: await status.textContent(), link: await dialog.getByLabel("Share link").inputValue() };
}

async function plays(page) {
  await page.getByRole("button", { name: /^play/i }).first().click();
  await page.waitForFunction(() => [...document.querySelectorAll("video")].some((video) =>
    video.readyState >= 2 && video.videoWidth > 0 && !video.error && video.currentTime > 0.2), undefined, { timeout: 60000 });
  return page.evaluate(() => [...document.querySelectorAll("video")].map((video) => video.currentSrc).filter(Boolean));
}

const owner = await newPage();
try {
  // 1. Visitor shares the sample.
  await owner.page.goto(`${target}/?demo=1`);
  const sample = await share(owner.page);
  assert.equal(sample.askedForPassword, false, "the sample needs no password");
  assert.match(sample.notice, /nothing was uploaded/);
  assert.match(sample.link, /\?share=demo[A-Za-z0-9_-]{16}$/);
  results.sample = { link: sample.link, notice: sample.notice };
  await owner.page.screenshot({ path: path.join(output, "1-sample-share.png") });

  // 2. A fresh profile opens it.
  const viewer = await newPage();
  await viewer.page.goto(sample.link);
  const banner = viewer.page.getByRole("complementary", { name: "Shared project" });
  await banner.getByText("Motion study").waitFor({ timeout: 60000 });
  results.banner = (await banner.textContent())?.replace(/\s+/g, " ").trim();
  assert.match(results.banner, /2 cuts · 4 saved versions/);
  assert.match(results.banner, /sample link, expires/);
  results.sampleSources = await plays(viewer.page);
  assert.ok(results.sampleSources.some((src) => src.includes("/demo/motion.mp4")), "sample streams from the site");
  await banner.getByRole("button", { name: "Open version history" }).click();
  await viewer.page.locator(".vcs-commit-title", { hasText: "Give the middle shot more breathing room" }).first().waitFor();
  await viewer.page.getByText("Compare other versions").click();
  await viewer.page.getByLabel("Compare from").selectOption({ label: "Cut · main" });
  await viewer.page.getByLabel("Compare to").selectOption({ label: "Cut · alternate" });
  await viewer.page.getByRole("button", { name: "Compare", exact: true }).click();
  await viewer.page.waitForTimeout(1000);
  await viewer.page.screenshot({ path: path.join(output, "2-sample-viewer-compare.png") });
  await viewer.context.close();

  // 3. Real footage, invite-only.
  if (process.env.TEST_VIDEO_A && process.env.SHARE_PUBLISH_KEY) {
    const editor = await newPage();
    await editor.page.goto(`${target}/`);
    await editor.page.locator('header input[type="file"]').first().setInputFiles(process.env.TEST_VIDEO_A);
    await editor.page.getByText(path.basename(process.env.TEST_VIDEO_A)).first().waitFor({ timeout: 60000 });
    await editor.page.getByRole("button", { name: "Versions" }).first().click();
    await editor.page.getByPlaceholder("Describe your edit").fill("Imported footage");
    await editor.page.getByRole("button", { name: "Save version" }).click();
    await editor.page.getByText("All changes saved").waitFor();
    const started = Date.now();
    const own = await share(editor.page, { password: process.env.SHARE_PUBLISH_KEY });
    assert.equal(own.askedForPassword, true, "own footage is invite-only");
    results.ownFootage = { notice: own.notice, publishMs: Date.now() - started };
    const ownViewer = await newPage();
    await ownViewer.page.goto(own.link);
    await ownViewer.page.getByRole("complementary", { name: "Shared project" }).waitFor();
    const sources = await plays(ownViewer.page);
    assert.ok(sources.some((src) => src.includes("backblazeb2.com")), `footage streams from the bucket: ${sources}`);
    results.ownFootage.streamsFromBucket = true;
    await ownViewer.page.screenshot({ path: path.join(output, "3-own-footage-viewer.png") });
    await ownViewer.context.close();
    // Clean up: stop the test link.
    // Stopping asks inside the panel; a native confirm would be a regression.
    editor.page.once("dialog", (dialog) => { errors.push(`native dialog: ${dialog.message()}`); void dialog.dismiss(); });
    await own.dialog.getByRole("button", { name: "Stop sharing" }).click();
    await own.dialog.getByRole("group", { name: "Stop sharing this project?" }).getByRole("button", { name: "Stop sharing" }).click();
    await own.dialog.getByText("Sharing stopped.").waitFor();
    await editor.context.close();
  }

  // 4. Stop the sample link; it stops opening.
  // Stopping asks inside the panel; a native confirm would be a regression.
  owner.page.once("dialog", (dialog) => { errors.push(`native dialog: ${dialog.message()}`); void dialog.dismiss(); });
  await sample.dialog.getByRole("button", { name: "Stop sharing" }).click();
  await sample.dialog.getByRole("group", { name: "Stop sharing this project?" }).getByRole("button", { name: "Stop sharing" }).click();
  await sample.dialog.getByText("Sharing stopped.").waitFor();
  const stopped = await newPage();
  await stopped.page.goto(sample.link);
  await stopped.page.getByText("This shared project could not be opened.").waitFor({ timeout: 60000 });
  await stopped.context.close();
  results.stopped = true;

  assert.deepEqual(errors, []);
  await writeFile(path.join(output, "results.json"), JSON.stringify({ ...results, errors }, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log(`PASS sharing on ${target}`);
} finally {
  await browser.close();
}

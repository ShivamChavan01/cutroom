// End-to-end check of Render MP4 in real Chrome, verified with ffprobe and ffmpeg.
//   EDITOR_URL=http://127.0.0.1:5186/ node scripts/verify-render.mjs
// Needs ffmpeg/ffprobe on PATH and a local dev server (assertions read the stores).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const target = new URL(process.env.EDITOR_URL ?? "http://127.0.0.1:5186/");
assert.ok(["localhost", "127.0.0.1"].includes(target.hostname), "Use a local Vite server; the check reads the stores");
const out = path.resolve(process.env.QA_OUTPUT_DIR ?? ".gstack/render-qa");
await mkdir(out, { recursive: true });
const results = { checks: [], errors: [] };
const pass = (name, detail) => { results.checks.push({ name, ...detail }); console.log(`PASS ${name}`); };

// Known fixtures: exact colours and tones, so pixels and audio can be checked.
const fixtures = {
  red: path.join(out, "red.mp4"),
  green: path.join(out, "green.mp4"),
  tone: path.join(out, "tone16k.wav"),
};
const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
ff("-f", "lavfi", "-i", "color=c=red:s=1280x720:r=30:d=2", "-f", "lavfi", "-i", "aevalsrc=0.7071*sin(2*PI*1000*t)|0.7071*sin(2*PI*1000*t):s=48000:d=2",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", fixtures.red);
ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=640x360:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", fixtures.green);
ff("-f", "lavfi", "-i", "aevalsrc=0.7071*sin(2*PI*440*t):s=16000:d=1", "-ac", "1", fixtures.tone);

function probe(file) {
  const json = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", file]).toString());
  return { video: json.streams.find((s) => s.codec_type === "video"), audio: json.streams.find((s) => s.codec_type === "audio"), duration: Number(json.format.duration) };
}
function pixel(file, seconds, x, y) {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 * 1024 * 1024 });
  const width = probe(file).video.width;
  const offset = (y * width + x) * 3;
  return [raw[offset], raw[offset + 1], raw[offset + 2]];
}
function near(actual, expected, tolerance = 40) { return actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance); }
function audio(file, from, seconds) {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-ss", String(from), "-t", String(seconds), "-i", file, "-f", "f32le", "-ac", "1", "-ar", "48000", "-"], { maxBuffer: 256 * 1024 * 1024 });
  const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  let sum = 0, crossings = 0;
  for (let i = 0; i < samples.length; i++) { sum += samples[i] ** 2; if (i > 0 && (samples[i - 1] < 0) !== (samples[i] < 0)) crossings++; }
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return { dbfs: 20 * Math.log10(Math.max(rms, 1e-9)), crossingsPerSecond: crossings / seconds };
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
// page.waitForFunction treats a returned promise as truthy, so async conditions are polled here.
async function until(page, predicate, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await page.evaluate(predicate)) return;
    await page.waitForTimeout(100);
  }
  throw new Error("Browser condition timed out");
}
async function renderFrom(page, name) {
  await page.getByRole("button", { name: "Export timeline" }).first().click();
  await page.getByRole("menuitem", { name: /Render MP4/ }).click();
  const dialog = page.locator("dialog.render-dialog[open]");
  await dialog.waitFor();
  await dialog.getByRole("radio", { name: /Full size/ }).check();
  await page.screenshot({ path: path.join(out, `${name}-idle.png`) });
  const download = page.waitForEvent("download", { timeout: 300_000 });
  await dialog.getByRole("button", { name: "Render", exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(out, `${name}-rendering.png`) });
  const file = path.join(out, `${name}.mp4`);
  await (await download).saveAs(file);
  await dialog.getByText(/^Saved .*\.mp4\.$/).waitFor();
  const opusNote = await dialog.getByText("Audio is Opus: plays in browsers and VLC, not in QuickTime.").count();
  await page.screenshot({ path: path.join(out, `${name}-done.png`) });
  return { file, opusNote };
}

try {
  // 1. A known timeline: red with a 1 kHz tone, a gap, a scaled green layer, and a 16 kHz mono tone.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await context.addInitScript(() => { delete window.showSaveFilePicker; });
  const page = await context.newPage();
  page.on("pageerror", (error) => results.errors.push(error.message));
  await page.goto(target.href);
  await page.locator('header input[type="file"]').first().setInputFiles([fixtures.red, fixtures.green, fixtures.tone]);
  await until(page, async () => {
    const names = Object.values((await import("/src/store.ts")).useEditorStore.getState().timeline.assets).map((asset) => asset.name);
    return ["red.mp4", "green.mp4", "tone16k.wav"].every((name) => names.includes(name));
  });
  await page.evaluate(async (root) => {
    const { useEditorStore } = await import("/src/store.ts");
    const { makeClip } = await import(`/@fs${root}/packages/engine/src/index.ts`);
    const timeline = useEditorStore.getState().timeline;
    const byName = (name) => Object.values(timeline.assets).find((asset) => asset.name === name).id;
    const clips = {
      red: makeClip({ id: "red", trackId: "v1", assetId: byName("red.mp4"), start: 0, inPoint: 0, duration: 1000, volume: 1 }),
      green: { ...makeClip({ id: "green", trackId: "v1", assetId: byName("green.mp4"), start: 1500, inPoint: 0, duration: 1000, volume: 1 }), x: 320, scaleX: 0.5, scaleY: 0.5 },
      tone: makeClip({ id: "tone", trackId: "a1", assetId: byName("tone16k.wav"), start: 500, inPoint: 0, duration: 1000, volume: 0.5 }),
    };
    useEditorStore.getState().loadTimeline({ ...timeline, fps: 30, clips });
  }, path.resolve(process.env.PROJECT_ROOT ?? "."));
  const aacEncodable = await page.evaluate(async () => (await AudioEncoder.isConfigSupported({ codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 2 })).supported === true);
  const { file, opusNote } = await renderFrom(page, "fixture");

  // 2. The container: H.264 + AAC, the canvas size, 30 fps, exactly 75 frames.
  const info = probe(file);
  assert.equal(info.video.codec_name, "h264");
  assert.equal(`${info.video.width}x${info.video.height}`, "1280x720");
  assert.equal(info.video.r_frame_rate, "30/1");
  assert.equal(Number(info.video.nb_read_frames), 75);
  // AAC where the browser can encode it (Chrome on macOS and Windows); Chrome on Linux falls back to Opus and says so.
  assert.equal(info.audio.codec_name, aacEncodable ? "aac" : "opus");
  if (!aacEncodable) assert.equal(opusNote, 1, "the dialog names the Opus fallback");
  assert.equal(Number(info.audio.sample_rate), 48000);
  assert.equal(info.audio.channels, 2);
  assert.ok(Math.abs(info.duration - 2.5) <= 0.04, `duration ${info.duration}`);
  pass("container", { codec: info.video.codec_name, audio: info.audio.codec_name, frames: info.video.nb_read_frames, duration: info.duration });

  // 3. Pixels: red, then the gap is black, then the green layer is scaled and moved right.
  const redCentre = pixel(file, 0.5, 640, 360);
  const gapCentre = pixel(file, 1.25, 640, 360);
  const greenRight = pixel(file, 2.0, 960, 360);
  const greenOutside = pixel(file, 2.0, 200, 360);
  assert.ok(near(redCentre, [255, 0, 0]), `red at 0.5 s: ${redCentre}`);
  assert.ok(near(gapCentre, [0, 0, 0]), `gap at 1.25 s: ${gapCentre}`);
  assert.ok(near(greenRight, [0, 255, 0]), `green at (960,360): ${greenRight}`);
  assert.ok(near(greenOutside, [0, 0, 0]), `outside the scaled layer: ${greenOutside}`);
  pass("pixels", { redCentre, gapCentre, greenRight, greenOutside });

  // 4. Audio: the red clip's 1 kHz tone, then only the 16 kHz tone at 440 Hz, then silence.
  const first = audio(file, 0.05, 0.4);
  const middle = audio(file, 1.05, 0.4);
  const last = audio(file, 2.05, 0.4);
  assert.ok(Math.abs(first.dbfs - -6) <= 3, `1 kHz tone level ${first.dbfs}`);
  assert.ok(Math.abs(first.crossingsPerSecond - 2000) <= 40, `1 kHz tone pitch ${first.crossingsPerSecond}`);
  assert.ok(Math.abs(middle.crossingsPerSecond - 880) <= 20, `440 Hz pitch ${middle.crossingsPerSecond}`);
  assert.ok(Math.abs(middle.dbfs - -12) <= 3, `440 Hz level at volume 0.5 ${middle.dbfs}`);
  assert.ok(last.dbfs < -60, `silence ${last.dbfs}`);
  pass("audio", { first, middle, last });
  await context.close();

  // 5. The guided sample renders end to end with sound.
  const sampleContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await sampleContext.addInitScript(() => { delete window.showSaveFilePicker; });
  const sample = await sampleContext.newPage();
  sample.on("pageerror", (error) => results.errors.push(error.message));
  await sample.goto(new URL("?demo=1", target).href);
  await sample.waitForFunction(() => [...document.querySelectorAll("[data-player-track] video")].some((video) => video.readyState >= 2), null, { timeout: 60_000 });
  const expected = await sample.evaluate(async () => {
    const timeline = (await import("/src/store.ts")).useEditorStore.getState().timeline;
    const duration = Math.max(...Object.values(timeline.clips).map((clip) => clip.start + clip.duration));
    return Math.ceil(duration * (timeline.fps ?? 30) / 1000);
  });
  const { file: sampleFile } = await renderFrom(sample, "sample");
  const sampleInfo = probe(sampleFile);
  assert.equal(Number(sampleInfo.video.nb_read_frames), expected);
  const sampleAudio = audio(sampleFile, 0, sampleInfo.duration);
  assert.ok(sampleAudio.dbfs > -50, `sample audio level ${sampleAudio.dbfs}`);
  pass("sample", { frames: sampleInfo.video.nb_read_frames, expected, audio: sampleAudio.dbfs });
  await sampleContext.close();

  assert.deepEqual(results.errors, []);
  pass("no page errors");
} catch (error) {
  results.failure = String(error?.stack ?? error);
  throw error;
} finally {
  await writeFile(path.join(out, "results.json"), JSON.stringify(results, null, 2));
  await browser.close();
}

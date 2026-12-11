import { describe, expect, it } from "vitest";
import { applyOp, emptyTimeline, makeClip, putAsset, type Asset, type Clip, type Timeline } from "@cutroom/engine";
import { commit, createRepo, viewCommit, type Repo } from "../vcs";
import { audibleClips, excludedTracks, frameCount, frameTimeMs, renderFileName, visualLayersAt, type ViewFilter } from "./plan";

const none: ViewFilter = { hiddenTrackIds: [], mutedTrackIds: [] };
const asset = (id: string, kind: Asset["kind"]): Asset => ({ id, kind, duration: 10_000, width: 1280, height: 720 });
const clip = (id: string, trackId: string, assetId: string, start: number, duration = 1000, extra: Partial<Clip> = {}): Clip =>
  ({ ...makeClip({ id, trackId, assetId, start, inPoint: 200, duration, volume: 1 }), ...extra });

function withClips(clips: readonly Clip[], tracks?: Timeline["tracks"]): Timeline {
  let timeline: Timeline = emptyTimeline("my-film");
  if (tracks) timeline = { ...timeline, tracks };
  for (const a of [asset("film", "video"), asset("still", "image"), asset("sound", "audio")]) timeline = putAsset(timeline, a);
  return { ...timeline, clips: Object.fromEntries(clips.map((c) => [c.id, c])) };
}

const twoVideoTracks: Timeline["tracks"] = [
  { id: "v1", kind: "video", name: "V1", muted: false },
  { id: "v2", kind: "video", name: "V2", muted: false },
  { id: "a1", kind: "audio", name: "A1", muted: false },
];

describe("frame timing", () => {
  it("counts frames by rounding the duration up", () => {
    expect(frameCount(2500, 30)).toBe(75);
    expect(frameCount(1, 30)).toBe(1);
    expect(frameCount(0, 30)).toBe(0);
  });

  it("places frame n at n * 1000 / fps without rounding", () => {
    expect(frameTimeMs(1, 30)).toBeCloseTo(33.3333, 3);
    expect(frameTimeMs(30, 30)).toBe(1000);
  });
});

describe("visual layers", () => {
  it("frame plan covers leading gaps with no layers", () => {
    const timeline = withClips([clip("late", "v1", "film", 1000)]);
    expect(visualLayersAt(timeline, 0, none)).toEqual([]);
    const at = visualLayersAt(timeline, 1000, none);
    expect(at).toHaveLength(1);
    expect(at[0]!.sourceTimeMs).toBe(at[0]!.clip.inPoint);
    expect(at[0]!.assetKind).toBe("video");
  });

  it("gives a cut boundary to the clip that starts there", () => {
    const timeline = withClips([clip("first", "v1", "film", 0), clip("second", "v1", "still", 1000)]);
    expect(visualLayersAt(timeline, 1000, none).map((layer) => layer.clip.id)).toEqual(["second"]);
  });

  it("orders layers bottom to top by track order", () => {
    const timeline = withClips([clip("top", "v2", "still", 0), clip("bottom", "v1", "film", 0)], twoVideoTracks);
    expect(visualLayersAt(timeline, 0, none).map((layer) => layer.clip.id)).toEqual(["bottom", "top"]);
  });

  it("treats images as visual and audio assets on a video track as not visual", () => {
    const image = withClips([clip("pic", "v1", "still", 0)]);
    expect(visualLayersAt(image, 0, none).map((layer) => layer.assetKind)).toEqual(["image"]);
    const sound = withClips([clip("noise", "v1", "sound", 0)]);
    expect(visualLayersAt(sound, 0, none)).toEqual([]);
  });

  it("drops hidden tracks but keeps view-muted ones", () => {
    const timeline = withClips([clip("a", "v1", "film", 0)]);
    expect(visualLayersAt(timeline, 0, { hiddenTrackIds: ["v1"], mutedTrackIds: [] })).toEqual([]);
    expect(visualLayersAt(timeline, 0, { hiddenTrackIds: [], mutedTrackIds: ["v1"] })).toHaveLength(1);
  });
});

describe("audible clips", () => {
  it("hears video and audio on any track, respecting detach, images and view mute", () => {
    const timeline = withClips([clip("shot", "v1", "film", 0), clip("pic", "v1", "still", 2000), clip("bed", "a1", "sound", 500)]);
    expect(audibleClips(timeline, none).map((entry) => entry.clip.id)).toEqual(["shot", "bed"]);

    const detached = applyOp(withClips([clip("shot", "v1", "film", 0)]), { type: "detachAudio", clipId: "shot", trackId: "a1" });
    const heard = audibleClips(detached, none);
    expect(heard.map((entry) => entry.clip.assetId)).toEqual(["film"]);
    expect(heard[0]!.clip.trackId).toBe("a1");

    expect(audibleClips(timeline, { hiddenTrackIds: [], mutedTrackIds: ["a1"] }).map((entry) => entry.clip.id)).toEqual(["shot"]);
  });

  it("carries the clip gain, clamped to [0, 1]", () => {
    const timeline = withClips([clip("loud", "a1", "sound", 0, 1000, { volume: 1.7 }), clip("soft", "a1", "sound", 1000, 1000, { volume: 0.25 })]);
    expect(audibleClips(timeline, none).map((entry) => entry.gain)).toEqual([1, 0.25]);
  });
});

describe("excluded tracks", () => {
  it("names hidden and muted tracks in track order, hidden winning", () => {
    const timeline = withClips([], twoVideoTracks);
    expect(excludedTracks(timeline, { hiddenTrackIds: ["v2"], mutedTrackIds: ["a1", "v2"] }))
      .toEqual([{ name: "V2", reason: "hidden" }, { name: "A1", reason: "muted" }]);
  });
});

describe("render file name", () => {
  const base = withClips([clip("a", "v1", "film", 0)]);
  function repoAtC4(): Repo {
    let repo = createRepo(base, "QA");
    for (const message of ["one", "two", "three", "four"]) repo = commit(repo, base, message, "QA");
    return repo;
  }

  it("names project, branch and commit, and marks unsaved edits", () => {
    const repo = repoAtC4();
    expect(repo.branches.main).toBe("c4");
    expect(renderFileName({ projectName: "my-film", repo, timeline: base })).toBe("my-film-main-c4.mp4");
    const edited = withClips([clip("a", "v1", "film", 500)]);
    expect(renderFileName({ projectName: "my-film", repo, timeline: edited })).toBe("my-film-main-c4-edited.mp4");
    expect(renderFileName({ projectName: "my-film", repo: viewCommit(repo, "c2"), timeline: base })).toBe("my-film-detached-c2.mp4");
    expect(renderFileName({ projectName: "my-film", repo: null, timeline: base })).toBe("my-film.mp4");
  });

  it("slugifies the project name, falling back to cutroom", () => {
    expect(renderFileName({ projectName: "  Été / Cut #2 ", repo: repoAtC4(), timeline: base })).toBe("ete-cut-2-main-c4.mp4");
    expect(renderFileName({ projectName: "///", repo: null, timeline: base })).toBe("cutroom.mp4");
  });
});

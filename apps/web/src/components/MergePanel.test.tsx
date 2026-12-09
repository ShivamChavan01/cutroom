import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyTimeline, makeClip, mergeTimelines, putAsset, type Timeline } from "@cutroom/engine";
import { checkout, createBranch, createRepo } from "../lib/vcs";
import { useEditorStore } from "../store";
import { useVcsStore } from "../vcsStore";
import { MergePanel } from "./MergePanel";

vi.mock("../vcsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vcsStore")>();
  return {
    ...actual,
    useVcsStore: Object.assign(
      <T,>(selector: (state: ReturnType<typeof actual.useVcsStore.getState>) => T) =>
        selector(actual.useVcsStore.getState()),
      { getState: actual.useVcsStore.getState, setState: actual.useVcsStore.setState },
    ),
  };
});

function renderedText(): string {
  return renderToStaticMarkup(<MergePanel />)
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");
}

describe("merge panel", () => {
  beforeEach(() => {
    const timeline = emptyTimeline("merge-panel-test");
    useEditorStore.getState().loadTimeline(timeline);
    useVcsStore.setState({ repo: createRepo(timeline, "tester"), pending: null });
  });

  it.each(["main", "release"])(
    "names the source and checked-out destination %s separately",
    (destination) => {
      const timeline = useEditorStore.getState().timeline;
      let repo = createBranch(createRepo(timeline, "tester"), "alternate");
      if (destination !== "main") {
        repo = checkout(createBranch(repo, destination), destination);
      }
      useVcsStore.setState({
        repo,
        pending: {
          sourceBranch: "alternate", targetBranch: "main", resolutions: [],
          baseId: "c0", workingTimeline: useEditorStore.getState().timeline, oursId: "c0", theirsId: "c0",
          result: mergeTimelines(timeline, timeline, timeline),
        },
      });

      expect(renderedText()).toContain(`Merging alternate into ${destination}`);
    },
  );

  it("explains how to start when no merge is pending", () => {
    expect(renderedText()).toContain("No merge in progress.");
    expect(renderedText()).not.toContain("Commit merge");
  });

  it("offers explicit choices for conflicting project settings", () => {
    const base = useEditorStore.getState().timeline;
    useVcsStore.setState({ pending: {
      sourceBranch: "alternate", targetBranch: "main", resolutions: [],
      baseId: "c0", workingTimeline: useEditorStore.getState().timeline, oursId: "c0", theirsId: "c0",
      result: mergeTimelines(base, { ...base, fps: 25 }, { ...base, fps: 24 }),
    } });
    expect(renderedText()).toContain("Project fps: 25 / 24");
    expect(renderedText()).toContain("Keep ours");
    expect(renderedText()).toContain("Take theirs");
  });

  it("names overlapping clips by their media, not their ids", () => {
    const withEnding = (t: Timeline, id: string, asset: string, name: string): Timeline => ({
      ...putAsset(t, { id: asset, kind: "video", duration: 3_000, name }),
      clips: { ...t.clips, [id]: makeClip({ id, trackId: "v1", assetId: asset, start: 6_000, inPoint: 0, duration: 3_000, volume: 1 }) },
    });
    const base = useEditorStore.getState().timeline;
    const result = mergeTimelines(base, withEnding(base, "clip-41324470", "sha-dragon", "dragon.mp4"), withEnding(base, "clip-35ab3795", "sha-sunset", "sunset.mp4"));
    expect(result.conflicts.some((conflict) => conflict.kind === "overlap")).toBe(true);
    useVcsStore.setState({ pending: {
      sourceBranch: "sunset-ending", targetBranch: "main", resolutions: [],
      baseId: "c0", workingTimeline: base, oursId: "c0", theirsId: "c0", result,
    } });
    const text = renderedText();
    expect(text).toContain("Keep dragon.mp4");
    expect(text).toContain("Keep sunset.mp4");
    expect(text).toContain("sunset.mp4 and dragon.mp4 overlap on video track V1");
    expect(text).not.toContain("clip-41324470");
  });
});

 it("shows every metadata resolution kind without inventing timeline bands", () => {
  const base = { ...emptyTimeline(), assets: { media: { id: "media", kind: "video" as const, duration: 1000, name: "base" } } };
  const ours = { ...base, assets: { media: { ...base.assets.media, name: "ours" } }, tracks: base.tracks.map(t => ({ ...t, name: "ours" })) };
  const theirs = { ...base, assets: { media: { ...base.assets.media, name: "theirs" } }, tracks: base.tracks.map(t => ({ ...t, name: "theirs" })) };
  useVcsStore.setState({ pending: { sourceBranch: "alternate", targetBranch: "main", resolutions: [], baseId: "c0", workingTimeline: ours, oursId: "c0", theirsId: "c0", result: mergeTimelines(base, ours, theirs) } });
  expect(renderedText()).toContain("Asset media.name");
  expect(renderedText()).toContain("Track v1.name");
  expect(renderedText()).toContain("Take theirs");
});

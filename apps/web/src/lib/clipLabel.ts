import { assetById, type Timeline } from "@cutroom/engine";

/**
 * What people call a clip: its media's file name. Clip ids are internal and
 * mean nothing to an editor, so they appear only when no name is known.
 * The first timeline that holds the clip wins.
 */
export function clipLabel(clipId: string, ...timelines: readonly Timeline[]): string {
  for (const timeline of timelines) {
    const clip = Object.hasOwn(timeline.clips, clipId) ? timeline.clips[clipId] : undefined;
    if (clip === undefined) continue;
    const name = assetById(timeline, clip.assetId)?.name?.trim();
    return name ? name : clipId;
  }
  return clipId;
}

/** Labels for two clips shown side by side; the same name twice gets the ids. */
export function clipPairLabels(a: string, b: string, ...timelines: readonly Timeline[]): readonly [string, string] {
  const left = clipLabel(a, ...timelines);
  const right = clipLabel(b, ...timelines);
  return left === right && a !== b ? [`${left} (${a})`, `${right} (${b})`] : [left, right];
}

/**
 * A finding's message with clip and asset ids replaced by file names. The
 * engine's messages name ids so they stay stable; people need names.
 */
export function readableMessage(finding: { readonly message: string; readonly clipIds: readonly string[] }, ...timelines: readonly Timeline[]): string {
  const names = new Map<string, string>();
  for (const id of finding.clipIds) names.set(id, clipLabel(id, ...timelines));
  for (const timeline of timelines) {
    for (const asset of Object.values(timeline.assets)) {
      const name = asset.name?.trim();
      if (name && !names.has(asset.id)) names.set(asset.id, name);
    }
  }
  // Longest ids first, so one id that prefixes another is never split.
  const ids = [...names.keys()].filter((id) => names.get(id) !== id).sort((a, b) => b.length - a.length);
  if (ids.length === 0) return finding.message;
  const escaped = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return finding.message.replace(new RegExp(`(?<![\\w-])(?:${escaped.join("|")})(?![\\w-])`, "g"), (id) => names.get(id) ?? id);
}

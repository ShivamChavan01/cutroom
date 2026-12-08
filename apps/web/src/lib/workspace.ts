import { SHARE_ID_PATTERN } from "../../server/shareProtocol";

const currentSearch = () => typeof location === "undefined" ? "" : location.search;

/** The share a `?share=<id>` link opens, or null for an ordinary workspace. */
export function shareIdFrom(search = currentSearch()): string | null {
  const id = new URLSearchParams(search).get("share");
  return id !== null && SHARE_ID_PATTERN.test(id) ? id : null;
}

export function isShareWorkspace(search = currentSearch()): boolean {
  return shareIdFrom(search) !== null;
}

/** A demo tab never reads, writes, or deletes the personal project namespace. */
export function isDemoWorkspace(search = currentSearch()): boolean {
  return new URLSearchParams(search).get("demo") === "1" && !isShareWorkspace(search);
}

/** Personal, sample and each opened share keep separate saved data. */
export function workspaceKey(key: string, search?: string): string {
  const share = shareIdFrom(search);
  if (share !== null) return `${key}.share-${share}`;
  return isDemoWorkspace(search) ? `${key}.demo-v1` : key;
}

export function demoHref(): string {
  return "?demo=1";
}

import { useState } from "react";
import { resetProject } from "../lib/persistence/usePersistence";
import { useSharedView } from "../lib/share/open";
import { useUiStore } from "../uiStore";
import { confirmAction } from "../lib/confirm";

/** Shown when this tab opened a share link: what it is, and that edits stay here. */
export function ShareBanner() {
  const { title, cuts, versions, updatedAt, expiresAt, error } = useSharedView();
  const [resetting, setResetting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const reset = async () => {
    if (!await confirmAction({
      title: "Reload the published version?",
      body: "Your changes to this shared project are discarded and the latest published version loads in their place.",
      confirmLabel: "Discard and reload",
      cancelLabel: "Keep my changes",
    })) return;
    setResetting(true);
    const ok = await resetProject();
    setResetting(false);
    setMessage(ok ? null : "Could not load the published version. Your copy was kept.");
  };

  if (error !== null) {
    return <aside className="share-banner is-error" role="alert" aria-label="Shared project">
      <div><strong>This shared project could not be opened.</strong> {error}</div>
    </aside>;
  }
  if (title === null) return null;
  const published = updatedAt === null ? "" : ` · published ${new Date(updatedAt).toLocaleString()}`;
  const expires = expiresAt === null ? "" : ` · sample link, expires ${new Date(expiresAt).toLocaleDateString()}`;
  return <aside className="share-banner" aria-label="Shared project">
    <div className="share-banner-copy">
      <span className="share-eyebrow">SHARED PROJECT</span>
      <strong>{title}</strong>
      <span>{cuts} {cuts === 1 ? "cut" : "cuts"} · {versions} saved {versions === 1 ? "version" : "versions"}{published}{expires}</span>
      {message !== null && <span role="alert" className="share-error">{message}</span>}
    </div>
    <div className="share-banner-actions">
      <button type="button" onClick={() => useUiStore.getState().setRail("versions")}>Open version history</button>
      <span className="share-banner-note">Changes you make stay on this device.</span>
      <button type="button" className="share-stop" disabled={resetting} onClick={() => void reset()}>{resetting ? "Loading…" : "Reload published version"}</button>
    </div>
  </aside>;
}

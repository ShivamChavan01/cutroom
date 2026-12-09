import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Link2 } from "lucide-react";
import { isUnchanged } from "@cutroom/engine";
import { Button } from "./ui/button";
import { useEditorStore } from "../store";
import { useVcsStore } from "../vcsStore";
import { currentCommit } from "../lib/vcs";
import { formatBytes } from "../lib/media/opfs";
import {
  publishShare, readOwnership, readPublishKey, shareUrl, sharesOnlySample, sharingStatus, stopSharing, writeOwnership, writePublishKey,
  type PublishProgress, type ShareOwnership,
} from "../lib/share/publish";

const PHASE_LABEL: Record<PublishProgress["phase"], string> = {
  reading: "Reading footage",
  uploading: "Uploading footage",
  publishing: "Publishing versions",
};

/**
 * Share: publish chosen cuts and their history to a link. Anyone with the
 * link can play each cut, browse its versions and compare them.
 */
export function ShareMenu() {
  const repo = useVcsStore((state) => state.repo);
  const timeline = useEditorStore((state) => state.timeline);
  const [open, setOpen] = useState(false);
  const [ownership, setOwnership] = useState<ShareOwnership | null>(() => readOwnership());
  const [chosen, setChosen] = useState<readonly string[] | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [progress, setProgress] = useState<PublishProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [available, setAvailable] = useState(false);
  const [keyRequired, setKeyRequired] = useState(false);
  const [publishKey, setPublishKey] = useState(() => readPublishKey());

  useEffect(() => {
    let live = true;
    void sharingStatus().then((status) => { if (live) { setAvailable(status.available); setKeyRequired(status.keyRequired); } });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!busy && rootRef.current?.contains(event.target as Node) === false) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      if (confirmingStop) setConfirmingStop(false);
      else setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, busy, confirmingStop]);

  useEffect(() => { if (!open) setConfirmingStop(false); }, [open]);

  const branches = useMemo(() => repo === null ? [] : Object.keys(repo.branches), [repo]);
  const selected = (chosen ?? branches).filter((name) => branches.includes(name));
  const defaultBranch = opening !== null && selected.includes(opening) ? opening
    : repo !== null && selected.includes(repo.currentBranch) ? repo.currentBranch : selected[0] ?? null;
  const unsaved = repo !== null && !isUnchanged(currentCommit(repo).timeline, timeline);
  const link = ownership === null ? null : shareUrl(ownership.id);
  const sampleOnly = repo !== null && sharesOnlySample(repo, selected);
  const needsKey = keyRequired && !sampleOnly;

  const toggle = (name: string) => setChosen(selected.includes(name) ? selected.filter((entry) => entry !== name) : [...selected, name]);

  const publish = async () => {
    if (repo === null || defaultBranch === null) return;
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true); setError(null); setNotice(null); setCopied(false);
    try {
      const result = await publishShare({
        repo, branches: selected, defaultBranch, title: timeline.id === "untitled" ? "Untitled project" : timeline.id,
        existing: ownership, onProgress: setProgress, signal: controller.signal,
        ...(keyRequired && publishKey.trim() !== "" ? { publishKey: publishKey.trim() } : {}),
      });
      if (keyRequired && publishKey.trim() !== "") writePublishKey(publishKey.trim());
      const next = { id: result.id, ownerToken: result.ownerToken };
      writeOwnership(next);
      setOwnership(next);
      setNotice(result.totalBytes === 0
        ? "Published. The sample footage streams from this site, so nothing was uploaded."
        : result.uploadedBytes === 0
          ? `Published. No new footage to upload (${formatBytes(result.totalBytes)} already on the server).`
          : `Published. Uploaded ${formatBytes(result.uploadedBytes)} of footage.`);
    } catch (cause) {
      setError(cause instanceof DOMException && cause.name === "AbortError" ? "Publishing was cancelled." : cause instanceof Error ? cause.message : "Could not publish this project.");
    } finally {
      setBusy(false); setProgress(null); abort.current = null;
    }
  };

  const stop = async () => {
    if (ownership === null) return;
    setBusy(true); setError(null);
    try {
      await stopSharing(ownership);
      writeOwnership(null);
      setOwnership(null);
      setNotice("Sharing stopped. The link no longer opens this project.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not stop sharing.");
    } finally { setBusy(false); setConfirmingStop(false); }
  };

  const copy = async () => {
    if (link === null) return;
    try { await navigator.clipboard.writeText(link); setCopied(true); }
    catch { setError("Copy failed. Select the link and copy it manually."); }
  };

  if (!available) return null;
  return (
    <div className="relative" ref={rootRef}>
      <Button size="sm" onClick={() => setOpen((was) => !was)} aria-haspopup="dialog" aria-expanded={open} title="Share this project with a link">
        <Link2 /> Share
      </Button>
      {open && (
        <section role="dialog" aria-label="Share this project" className="share-panel">
          <h2>Share this project</h2>
          <p className="share-help">Anyone with the link can play these cuts, browse every saved version and compare them. Changes they make stay on their device.</p>

          {branches.length === 0 ? <p className="share-help">Save a version before sharing.</p> : <>
            <fieldset className="share-cuts" disabled={busy}>
              <legend>Cuts to share</legend>
              {branches.map((name) => {
                const head = repo?.commits[repo.branches[name] ?? ""];
                return <label key={name}>
                  <input type="checkbox" checked={selected.includes(name)} onChange={() => toggle(name)} />
                  <span className="share-cut-name">{name}</span>
                  <span className="share-cut-message" title={head?.message}>{head?.message}</span>
                </label>;
              })}
            </fieldset>
            {selected.length > 1 && <label className="share-opening">Opens on
              <select value={defaultBranch ?? ""} disabled={busy} onChange={(event) => setOpening(event.target.value)}>
                {selected.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>}
            {keyRequired && sampleOnly && <p className="share-help">Sample links need no password and stop working after 7 days. With the publish password, the link is permanent.</p>}
            {needsKey && <p className="share-help">Sharing your own footage is invite-only during early access.</p>}
            {keyRequired && <label className="share-opening">{needsKey ? "Publish password" : "Publish password (optional)"}
              <input type="password" value={publishKey} disabled={busy} autoComplete="current-password"
                onChange={(event) => setPublishKey(event.target.value)} aria-label="Publish password" />
            </label>}
            {unsaved && <p className="share-warning">Your latest edits are not saved as a version, so they are not included. Save a version to share them.</p>}
          </>}

          {progress !== null && <div className="share-progress" role="status">
            <span>{PHASE_LABEL[progress.phase]}{progress.totalBytes > 0 ? ` · ${formatBytes(progress.doneBytes)} of ${formatBytes(progress.totalBytes)}` : ""}</span>
            <progress max={Math.max(progress.totalBytes, 1)} value={progress.totalBytes === 0 ? 1 : progress.doneBytes} />
          </div>}
          {error !== null && <p role="alert" className="share-error">{error}</p>}
          {notice !== null && <p role="status" className="share-notice">{notice}</p>}

          {link !== null && <div className="share-link">
            <input type="text" readOnly value={link} aria-label="Share link" onFocus={(event) => event.currentTarget.select()} />
            <Button size="sm" onClick={() => void copy()}>{copied ? <><Check /> Copied</> : <><Copy /> Copy</>}</Button>
          </div>}

          {confirmingStop && link !== null
            ? <StopSharingConfirm busy={busy} onKeep={() => setConfirmingStop(false)} onStop={() => void stop()} />
            : <div className="share-actions">
              {busy && progress !== null
                ? <Button size="sm" variant="ghost" onClick={() => abort.current?.abort()}>Cancel</Button>
                : link !== null && <button type="button" className="share-stop" disabled={busy} onClick={() => { setError(null); setConfirmingStop(true); }}>Stop sharing</button>}
              <Button size="sm" variant="default" disabled={busy || selected.length === 0 || defaultBranch === null || (needsKey && publishKey.trim() === "")} onClick={() => void publish()}>
                {busy ? "Publishing…" : link === null ? "Create link" : "Update link"}
              </Button>
            </div>}
        </section>
      )}
    </div>
  );
}

/**
 * Asks before a link is stopped, inside the share panel. Keeping the link is
 * the focused choice, so Enter or a stray click never breaks a link people use.
 */
export function StopSharingConfirm({ busy, onKeep, onStop }: { busy: boolean; onKeep: () => void; onStop: () => void }) {
  return (
    <div className="share-confirm" role="group" aria-labelledby="share-confirm-title" aria-describedby="share-confirm-help">
      <p id="share-confirm-title" className="share-confirm-title">Stop sharing this project?</p>
      <p id="share-confirm-help" className="share-help">The link stops working for everyone who has it, right away. You can create a new link later, but it will have a different address.</p>
      <div className="share-confirm-actions">
        <Button size="sm" variant="ghost" autoFocus disabled={busy} onClick={onKeep}>Keep sharing</Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={onStop}>{busy ? "Stopping…" : "Stop sharing"}</Button>
      </div>
    </div>
  );
}

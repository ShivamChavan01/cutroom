import {useState} from "react";
import {useEditorStore} from "../store";
import {useVcsStore} from "../vcsStore";
import {useUiStore} from "../uiStore";
import {head} from "../lib/vcs";
import {resetProject} from "../lib/persistence/usePersistence";
import {describeDemo} from "../lib/demo/guide";
import {Button} from "./ui/button";
import {confirmAction} from "../lib/confirm";

export function DemoGuide() {
  const dismiss = () => document.getElementById("sample-guide")?.hidePopover();
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const repo = useVcsStore(state => state.repo);
  const pending = useVcsStore(state => state.pending);
  const diff = useVcsStore(state => state.diffOverlay);
  const timeline = useEditorStore(state => state.timeline);
  const rail = useUiStore(state => state.rail);
  if (repo === null) return null;
  const view = describeDemo({repo, pending, diff, timeline, rail});
  const advance = () => {
    try {
      const vcs = useVcsStore.getState(), ui = useUiStore.getState();
      const liveRepo = vcs.repo;
      if (liveRepo === null) throw new Error("The workspace is still loading.");
      const current = describeDemo({repo: liveRepo, pending: vcs.pending, diff: vcs.diffOverlay, timeline: useEditorStore.getState().timeline, rail: ui.rail});
      switch (current.kind) {
        case "intro": case "return": ui.setRail("versions"); break;
        case "versions": case "comparison":
          vcs.setDiff(head(liveRepo, "main").timeline, "main", head(liveRepo, "alternate").timeline, "alternate");
          ui.openTab("diff"); break;
        case "compare": ui.openTab(vcs.beginMerge("alternate") === "pending" ? "merge" : "timeline"); break;
        case "conflict": case "resolved": ui.openTab("merge"); break;
        case "merged": ui.setRail("issues"); break;
        case "findings": ui.setPropertiesTab("assistant"); dismiss(); break;
        case "changed": if (vcs.pending !== null) ui.openTab("merge"); else ui.setRail("versions"); break;
        default: {const exhaustive: never = current.kind; return exhaustive;}
      }
      setError(null);
    } catch (cause) {setError(cause instanceof Error ? cause.message : "Could not continue the sample.");}
  };
  const reset = async () => {
    const confirmed = await confirmAction({
      title: "Reset the sample?",
      body: "Sample edits and any pending merge are discarded. Your personal project is untouched.",
      confirmLabel: "Reset sample",
      cancelLabel: "Keep edits",
    });
    // Opening a modal dialog closes popovers, so bring the guide back where the user left it.
    try { document.getElementById("sample-guide")?.showPopover(); } catch { /* already open */ }
    if (!confirmed) return;
    setResetting(true);
    const ok = await resetProject();
    setResetting(false);
    if (ok) {setError(null);}
    else setError("Could not reset the sample. Check the storage message below.");
  };
  return <aside id="sample-guide" popover="auto" className="demo-guide" aria-label="Demo walkthrough">
      <div className="demo-guide-copy"><span className="demo-eyebrow">GUIDED SAMPLE · {view.step} / 6</span><h2>{view.title}</h2><p>{view.text}</p>{error !== null && <p role="alert">{error}</p>}</div>
      <div className="demo-guide-actions"><Button size="sm" onClick={advance}>{view.label}</Button><button onClick={dismiss}>Close guide</button></div>
    <button className="demo-reset" disabled={resetting} onClick={() => void reset()}>{resetting ? "Resetting…" : "Reset sample"}</button>
  </aside>;
}

import { useEffect, useRef, useState } from "react";
import { settleConfirm, useConfirmStore, type ConfirmRequest } from "../lib/confirm";
import { Button } from "./ui/button";

/** Hosts the single in-app dialog for confirmations, text questions and messages. Mounted once in App. */
export function ConfirmDialog() {
  const request = useConfirmStore((state) => state.request);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (request !== null && !dialog.open) dialog.showModal();
    if (request === null && dialog.open) dialog.close();
  }, [request]);

  return <dialog
    ref={ref}
    className={request?.tone === "default" ? "confirm-dialog is-neutral" : "confirm-dialog"}
    aria-labelledby="confirm-dialog-title"
    aria-describedby="confirm-dialog-body"
    onCancel={(event) => { event.preventDefault(); settleConfirm(false); }}
    onClick={(event) => { if (event.target === event.currentTarget) settleConfirm(false); }}
  >
    {request !== null && <ConfirmDialogBody key={`${request.title}\n${request.body}`} request={request} onKeep={() => settleConfirm(false)} onConfirm={(text) => settleConfirm(true, text)} />}
  </dialog>;
}

export function ConfirmDialogBody({ request, onKeep, onConfirm }: {
  request: ConfirmRequest;
  onKeep: () => void;
  onConfirm: (text: string) => void;
}) {
  const [text, setText] = useState(request.input?.value ?? "");
  const single = request.cancelLabel === null;
  const destructive = (request.tone ?? "destructive") === "destructive";
  return <form className="confirm-dialog-inner" onSubmit={(event) => { event.preventDefault(); onConfirm(text); }}>
    <h2 id="confirm-dialog-title">{request.title}</h2>
    <p id="confirm-dialog-body">{request.body}</p>
    {request.input !== undefined && <input type="text" aria-label={request.input.label} value={text} autoFocus
      onChange={(event) => setText(event.target.value)} />}
    <div className="confirm-dialog-actions">
      {!single && <Button type="button" size="sm" variant="ghost" autoFocus={request.input === undefined && destructive} onClick={onKeep}>{request.cancelLabel ?? "Cancel"}</Button>}
      <Button type="submit" size="sm" variant={destructive ? "destructive" : "default"} autoFocus={request.input === undefined && (single || !destructive)}>{request.confirmLabel}</Button>
    </div>
  </form>;
}

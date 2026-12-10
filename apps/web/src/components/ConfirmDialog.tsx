import { useEffect, useRef } from "react";
import { settleConfirm, useConfirmStore, type ConfirmRequest } from "../lib/confirm";
import { Button } from "./ui/button";

/** Hosts the single in-app confirmation. Mounted once in App. */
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
    className="confirm-dialog"
    aria-labelledby="confirm-dialog-title"
    aria-describedby="confirm-dialog-body"
    onCancel={(event) => { event.preventDefault(); settleConfirm(false); }}
    onClick={(event) => { if (event.target === event.currentTarget) settleConfirm(false); }}
  >
    {request !== null && <ConfirmDialogBody request={request} onKeep={() => settleConfirm(false)} onConfirm={() => settleConfirm(true)} />}
  </dialog>;
}

export function ConfirmDialogBody({ request, onKeep, onConfirm }: {
  request: ConfirmRequest;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  return <div className="confirm-dialog-inner">
    <h2 id="confirm-dialog-title">{request.title}</h2>
    <p id="confirm-dialog-body">{request.body}</p>
    <div className="confirm-dialog-actions">
      <Button size="sm" variant="ghost" autoFocus onClick={onKeep}>{request.cancelLabel ?? "Cancel"}</Button>
      <Button size="sm" variant="destructive" onClick={onConfirm}>{request.confirmLabel}</Button>
    </div>
  </div>;
}

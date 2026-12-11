import { create } from "zustand";

/** What the in-app dialog asks or tells. It replaces the browser's confirm, prompt and alert. */
export interface ConfirmRequest {
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  /** Omitted: "Cancel". null: a message with a single button. */
  readonly cancelLabel?: string | null;
  /** "destructive" for discarding work; "default" for neutral actions. */
  readonly tone?: "destructive" | "default";
  /** Present when the dialog asks for text. */
  readonly input?: { readonly label: string; readonly value: string };
}

interface Pending extends ConfirmRequest {
  readonly settle: (confirmed: boolean, text: string) => void;
}

export const useConfirmStore = create<{ readonly request: Pending | null }>(() => ({ request: null }));

function open(request: ConfirmRequest, settle: Pending["settle"]): void {
  useConfirmStore.getState().request?.settle(false, "");
  useConfirmStore.setState({ request: { ...request, settle } });
}

/** Ask inside the app instead of the browser's native confirm. Resolves false when dismissed. */
export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  return new Promise((resolve) => open(request, (confirmed) => resolve(confirmed)));
}

/** Ask for text inside the app instead of window.prompt. Resolves null when dismissed. */
export function promptText(request: ConfirmRequest & { readonly input: { readonly label: string; readonly value: string } }): Promise<string | null> {
  return new Promise((resolve) => open({ tone: "default", ...request }, (confirmed, text) => resolve(confirmed ? text : null)));
}

/** Tell the user something inside the app instead of window.alert. */
export function showNotice(title: string, body: string): Promise<void> {
  return new Promise((resolve) => open({ title, body, confirmLabel: "OK", cancelLabel: null, tone: "default" }, () => resolve()));
}

export function settleConfirm(confirmed: boolean, text = ""): void {
  const { request } = useConfirmStore.getState();
  if (request === null) return;
  useConfirmStore.setState({ request: null });
  request.settle(confirmed, text);
}

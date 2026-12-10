import { create } from "zustand";

/** What the in-app confirmation asks. The confirm button is always the destructive one. */
export interface ConfirmRequest {
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
}

interface Pending extends ConfirmRequest {
  readonly resolve: (confirmed: boolean) => void;
}

export const useConfirmStore = create<{ readonly request: Pending | null }>(() => ({ request: null }));

/** Ask inside the app instead of the browser's native confirm. Resolves false when dismissed. */
export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  return new Promise((resolve) => {
    useConfirmStore.getState().request?.resolve(false);
    useConfirmStore.setState({ request: { ...request, resolve } });
  });
}

export function settleConfirm(confirmed: boolean): void {
  const { request } = useConfirmStore.getState();
  if (request === null) return;
  useConfirmStore.setState({ request: null });
  request.resolve(confirmed);
}

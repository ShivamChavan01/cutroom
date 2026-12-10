import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmDialogBody } from "./ConfirmDialog";
import { confirmAction, settleConfirm, useConfirmStore } from "../lib/confirm";

const ask = { title: "Reset the sample?", body: "Sample edits are discarded.", confirmLabel: "Reset sample", cancelLabel: "Keep edits" };

describe("in-app confirmation", () => {
  it("resolves true only when confirmed, and clears the request", async () => {
    const answer = confirmAction(ask);
    expect(useConfirmStore.getState().request?.title).toBe("Reset the sample?");
    settleConfirm(true);
    await expect(answer).resolves.toBe(true);
    expect(useConfirmStore.getState().request).toBeNull();
  });

  it("resolves false when dismissed", async () => {
    const answer = confirmAction(ask);
    settleConfirm(false);
    await expect(answer).resolves.toBe(false);
  });

  it("declines an earlier question when a new one replaces it", async () => {
    const first = confirmAction(ask);
    const second = confirmAction({ ...ask, title: "Reset this project?" });
    await expect(first).resolves.toBe(false);
    expect(useConfirmStore.getState().request?.title).toBe("Reset this project?");
    settleConfirm(true);
    await expect(second).resolves.toBe(true);
  });

  it("renders the safe choice first with focus, and the destructive label", () => {
    const html = renderToStaticMarkup(<ConfirmDialogBody request={ask} onKeep={() => {}} onConfirm={() => {}} />);
    expect(html).toContain('id="confirm-dialog-title"');
    expect(html.indexOf("Keep edits")).toBeLessThan(html.indexOf("Reset sample</button>"));
  });
});

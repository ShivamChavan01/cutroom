import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmDialogBody } from "./ConfirmDialog";
import { confirmAction, promptText, settleConfirm, showNotice, useConfirmStore } from "../lib/confirm";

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

  it("returns typed text for a question, and null when dismissed", async () => {
    const ask = { title: "Tags for a.mp4", body: "Separate tags with commas.", confirmLabel: "Save tags", input: { label: "Tags", value: "b-roll" } };
    const saved = promptText(ask);
    settleConfirm(true, "b-roll, sunset");
    await expect(saved).resolves.toBe("b-roll, sunset");
    const dismissed = promptText(ask);
    settleConfirm(false);
    await expect(dismissed).resolves.toBeNull();
  });

  it("renders a message with a single OK button", async () => {
    const shown = showNotice("Could not save the version", "Storage is full.");
    const request = useConfirmStore.getState().request;
    expect(request?.cancelLabel).toBeNull();
    const html = renderToStaticMarkup(<ConfirmDialogBody request={request!} onKeep={() => {}} onConfirm={() => {}} />);
    expect(html).not.toContain("Cancel");
    expect(html).toContain(">OK</button>");
    settleConfirm(true);
    await expect(shown).resolves.toBeUndefined();
  });

  it("prefills the text field for a question", () => {
    const html = renderToStaticMarkup(<ConfirmDialogBody request={{ title: "Tags", body: "b", confirmLabel: "Save tags", input: { label: "Tags", value: "b-roll" } }} onKeep={() => {}} onConfirm={() => {}} />);
    expect(html).toContain('aria-label="Tags"');
    expect(html).toContain('value="b-roll"');
  });
});

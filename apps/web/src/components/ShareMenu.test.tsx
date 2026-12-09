import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { StopSharingConfirm } from "./ShareMenu";

describe("stopping a share link", () => {
  it("asks inside the panel, says what breaks, and focuses keeping the link", () => {
    const html = renderToStaticMarkup(<StopSharingConfirm busy={false} onKeep={() => {}} onStop={() => {}} />);
    expect(html).toContain("Stop sharing this project?");
    expect(html).toContain("The link stops working for everyone who has it");
    expect(html).toContain('aria-labelledby="share-confirm-title"');
    // Keep comes first; React renders autoFocus as no markup, so check order instead.
    expect(html.indexOf("Keep sharing")).toBeLessThan(html.lastIndexOf("Stop sharing"));
  });

  it("locks both choices and says so while the link is being stopped", () => {
    const html = renderToStaticMarkup(<StopSharingConfirm busy onKeep={() => {}} onStop={() => {}} />);
    expect(html).toContain("Stopping…");
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });
});

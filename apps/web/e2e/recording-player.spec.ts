import { expect, test } from "@playwright/test";

test("plays native browser snapshots in an isolated recording viewer", async ({ page }) => {
  await page.goto("/");
  await page.setContent('<iframe title="Replay" sandbox="allow-scripts allow-same-origin" src="/recording-player/index.html"></iframe>');
  const frame = page.frameLocator('iframe[title="Replay"]');
  await expect(frame.getByRole("status")).toHaveText("Loading recording…");
  const inner = page.frames().find(item => item.url().endsWith("/recording-player/index.html"))!;
  await inner.waitForLoadState("load");
  await page.locator("iframe").evaluate(element => {
    const html = {
      id: 1, type: 0, childNodes: [{
        id: 2, type: 2, tagName: "html", attributes: {}, childNodes: [{
          id: 3, type: 2, tagName: "body", attributes: {}, childNodes: [{
            id: 4, type: 2, tagName: "p", attributes: {}, childNodes: [{ id: 5, type: 3, textContent: "Native recording snapshot" }],
          }],
        }],
      }],
    };
    (element as HTMLIFrameElement).contentWindow?.postMessage({ type: "loomy-replay", events: [
      { type: 4, timestamp: 10, data: { href: "https://example.com", width: 1280, height: 720 } },
      { type: 2, timestamp: 20, data: { node: html, initialOffset: { left: 0, top: 0 } } },
      { type: 3, timestamp: 1020, data: { source: 3, id: 1, x: 0, y: 0 } },
    ] }, location.origin);
  });
  await expect(frame.getByRole("status")).toHaveText("1 s");
  await expect(frame.getByRole("button", { name: "Play" })).toBeEnabled();
  await expect(frame.locator("#viewer iframe")).toHaveAttribute("sandbox", "allow-same-origin");
  await expect(frame.frameLocator("#viewer iframe").getByText("Native recording snapshot")).toBeVisible();
  await frame.getByRole("button", { name: "Play" }).click();
  await expect(frame.getByRole("button", { name: "Pause" })).toBeVisible();
});

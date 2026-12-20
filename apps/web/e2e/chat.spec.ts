/** Product assertions for the durable Loomy chat API. */
import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";
import type { RunEvent } from "@loomy/contracts";
import type { WorkflowSnapshot } from "@loomy/contracts/workflow";
import { REAL_APPS } from "@loomy/contracts/apps";
import { avatarColors } from "@loomy/contracts/avatar";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

async function capture(target: Page | Locator, name: string) {
  const directory = process.env.LOOMY_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await target.screenshot({ path: join(directory, name), animations: "disabled" });
}

/** Preserve the tested width while fitting long cards between the fixed chat controls for review. */
async function captureWorkflow(card: Locator, name: string) {
  if (!process.env.LOOMY_SCREENSHOT_DIR) return;
  const page = card.page();
  const viewport = page.viewportSize()!;
  const height = await card.evaluate(element => element.offsetHeight);
  try {
    await page.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, height + 320) });
    await card.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
    await capture(card, name);
  } finally {
    await page.setViewportSize(viewport);
  }
}

async function signIn(page: Page, user = "Alice") {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: `Continue as ${user}` }).click();
  await expect(page.getByRole("navigation", { name: "Bots" })).toBeVisible();
}
async function createBot(page: Page, name: string, color?: string) {
  await expect(page.getByRole("button", { name: /^(New bot|Create a bot)$/i })).toHaveCount(1);
  await page.getByRole("navigation", { name: "Bots" }).getByRole("button", { name: "New bot", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  if (color) await page.getByRole("radio", { name: color, exact: true }).click();
  await page.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/bots\//);
}
async function send(page: Page, prompt: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(prompt);
  await page.getByRole("button", { name: "Send message" }).click();
}

async function editBot(page: Page, name: string) {
  await page.getByRole("link", { name: new RegExp(name) }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit bot" }).click();
}

test("streams and reconnects without duplicates; persists by bot and account", async ({ page, browser, request }) => {
  await signIn(page);
  const name = "Reader";
  await createBot(page, name);
  const firstBotUrl = page.url();
  let cut = false;
  let resumed = false;
  // Simulate a transport failure after the first complete event. The next
  // request must carry that cursor and replay without repeating the prompt.
  await page.route("**/api/loomy/bots/*/runs/*/events?cursor=*", async (route) => {
    const cursor = route.request().headers()["last-event-id"];
    if (cut) { if (Number(cursor) > 0) resumed = true; return route.continue(); }
    cut = true;
    const response = await route.fetch();
    const body = await response.text();
    const first = body.slice(0, body.indexOf("\n\n") + 2);
    await route.fulfill({ status: 200, contentType: "text/event-stream", body: first });
  });
  await send(page, "Hello, Loomy!");
  await expect(page.getByTestId("assistant-reply")).toHaveText("I received your message: Hello, Loomy!");
  expect(resumed).toBe(true);
  await capture(page, "streamed-chat.png");
  await page.unroute("**/api/loomy/bots/*/runs/*/events?cursor=*");
  await page.reload();
  await expect(page.getByTestId("assistant-reply")).toHaveText("I received your message: Hello, Loomy!");
  await createBot(page, "Writer");
  await expect(page.getByRole("log").getByText("Hello, Loomy!", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("navigation").getByText("Hello, Loomy!", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: new RegExp(name) }).click();
  await expect(page.getByTestId("assistant-reply")).toHaveText("I received your message: Hello, Loomy!");
  const second = await browser.newContext({ baseURL: new URL(firstBotUrl).origin, reducedMotion: "reduce" });
  const bob = await second.newPage();
  await signIn(bob, "Bob");
  await bob.goto(firstBotUrl);
  await expect(bob.getByRole("heading", { name: "Bot not found" })).toBeVisible();
  const unauthenticated = await request.get(`http://127.0.0.1:3001/api/loomy/bots`);
  expect(unauthenticated.status()).toBe(401);
  await second.close();
});

test("copy and reply apply to a single message and preserve the draft", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page);
  await createBot(page, "Notebook");
  await send(page, "Keep the blue cover");
  const log = page.getByRole("log");
  const user = log.locator(".is-user").first();
  const assistant = log.locator(".is-assistant").first();
  const answer = "I received your message: Keep the blue cover";
  await expect(assistant.getByTestId("assistant-reply")).toHaveText(answer);
  await expect(assistant.locator(".message-actions")).toHaveCSS("opacity", "0");
  await assistant.getByTestId("assistant-reply").hover();
  await expect(assistant.locator(".message-actions")).toHaveCSS("opacity", "1");
  await assistant.getByRole("button", { name:"More message options" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.locator("time")).toContainText("Today");
  await expect(menu.getByRole("menuitem")).toHaveCount(1);
  await capture(page, "message-options.png");
  await menu.getByRole("menuitem", {name:"Copy"}).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(answer);

  const input = page.getByRole("textbox", {name:"Message"});
  const preview = page.getByRole("region", {name:"Replying to"});
  await input.fill("What about the back?");
  await user.locator(".chat-bubble").hover();
  await user.getByRole("button", {name:"Reply"}).click();
  await expect(preview).toContainText("You");
  await expect(input).toBeFocused();
  await assistant.getByTestId("assistant-reply").hover();
  await assistant.getByRole("button", {name:"Reply"}).click();
  await expect(preview).toHaveCount(1);
  await expect(preview).toContainText(answer);
  await expect(preview).not.toContainText("You");
  await expect(assistant.getByRole("status")).toHaveCount(0);
  await capture(page, "reply-preview.png");
  await page.getByRole("button", {name:"Cancel reply"}).click();
  await expect(preview).toHaveCount(0);
  await expect(input).toHaveValue("What about the back?");

  await page.setViewportSize({width:390, height:750});
  await assistant.getByTestId("assistant-reply").hover();
  await assistant.getByRole("button", {name:"More message options"}).click();
  await menu.getByRole("menuitem", {name:"Reply"}).click();
  await expect(input).toBeFocused();
  await input.press("Enter");
  await expect(preview).toHaveCount(0);
  await expect(log.locator(".is-user")).toHaveCount(2);
  await page.reload();
  const sent = log.locator(".is-user").last();
  await expect(sent).toContainText(answer);
  await expect(sent).toContainText("What about the back?");
  await expect(log.locator("article > time")).toHaveCount(1);
  await capture(page, "reply-mobile.png");
});

test("switching bots keeps navigation mounted across clicks and browser history", async ({ page }) => {
  await signIn(page);
  await createBot(page, "North");
  const north = page.url();
  await createBot(page, "South");
  const south = page.url();
  const nav = page.getByRole("navigation", { name: "Bots" });
  const canvas = await nav.getByRole("link", { name: /North/ }).locator("canvas").elementHandle();
  const requests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/loomy/bots") requests.push(request.url());
  });
  await nav.getByRole("link", { name: /North/ }).click();
  await expect(page).toHaveURL(north);
  await expect(page.getByRole("heading", { name: "North", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(south);
  await expect(page.getByRole("heading", { name: "South", exact: true })).toBeVisible();
  await page.goForward();
  await expect(nav.getByRole("link", { name: /North/ })).toHaveAttribute("aria-current", "page");
  expect(await canvas.evaluate((element) => element.isConnected)).toBe(true);
  expect(requests).toEqual([]);

  // Editing another row must leave this bot's conversation and draft in place.
  const draft = page.getByRole("textbox", { name: "Message" });
  await draft.fill("For North");
  await editBot(page, "South");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("South");
  await page.getByLabel("Name", { exact: true }).fill("South pole");
  await page.getByRole("button", { name: "Save settings" }).click();
  const renamed = nav.getByRole("link", { name: "South pole" });
  await expect(renamed).toBeVisible();
  await expect(page).toHaveURL(north);
  await expect(draft).toHaveValue("For North");
  await renamed.press("Shift+F10");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("South pole");
  await page.keyboard.press("Escape");
});

test("renders Markdown in assistant replies after streaming and reload", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Markdown assistant");
  await send(page, [
    "Markdown sample",
    "",
    "## Checklist",
    "",
    "- **Read** the [guide](https://example.com/guide)",
    "",
    "| Item | Status |",
    "| --- | --- |",
    "| Draft | Ready |",
    "",
    "```js",
    "const ready = true;",
    "```",
    "",
    "![Remote image](https://example.com/image.png)",
  ].join("\n"));

  const reply = page.getByTestId("assistant-reply");
  await expect(reply.getByRole("heading", { name: "Checklist" })).toBeVisible();
  await expect(reply.getByRole("listitem").locator('[data-streamdown="strong"]')).toHaveText("Read");
  await expect(reply.getByRole("button", { name: "guide", exact: true })).toBeVisible();
  await expect(reply.getByRole("cell", { name: "Ready" })).toBeVisible();
  await expect(reply.locator("pre")).toContainText("const ready = true;");
  await expect(page.getByTestId("turn-activity")).toHaveCount(0);
  await expect(reply.locator("img")).toHaveCount(0);
  await page.reload();
  await expect(reply.getByRole("heading", { name: "Checklist" })).toBeVisible();
  await expect(reply.getByRole("cell", { name: "Ready" })).toBeVisible();
  await capture(reply, "markdown-chat.png");
});

test("schedule panel, approvals and browser artifacts", async ({ page, request }) => {
  await signIn(page);
  const name = "Morning assistant";
  await createBot(page, name);
  await send(page, "Send me a morning brief every day at 9 AM India time.");
  await page.getByRole("button", { name: `Schedules for ${name}` }).click();
  const panel = page.getByRole("complementary", { name: "Schedules" });
  await expect(panel.getByText("Send me a morning brief", { exact: true })).toBeVisible();
  await panel.getByRole("switch", { name: "Disable Send me a morning brief" }).click();
  await expect(panel.getByRole("switch", { name: "Enable Send me a morning brief" })).not.toBeChecked();
  await panel.getByRole("switch", { name: "Enable Send me a morning brief" }).click();
  await expect(panel.getByRole("switch", { name: "Disable Send me a morning brief" })).toBeChecked();
  await expect(panel.getByText(/09:00 AM, every day/i)).toBeVisible();
  await expect(panel.getByText("0 9 * * *",{exact:false})).toHaveCount(0);
  await expect(panel.getByRole("button",{name:"See bot’s screen"})).toBeVisible();
  await capture(page, "schedule-panel.png");
  await panel.getByRole("button", { name: "Close schedules" }).click();
  await send(page, "/approve Write a demo draft");
  const approval = page.getByRole("region", { name: "Approval required" });
  await approval.getByRole("button", { name: "Deny" }).click();
  await expect(page.getByText("Action denied; nothing was executed.")).toBeVisible();
  await send(page,"Open the browser");
  await expect(page.getByTestId("assistant-reply").last()).toHaveText("I received your message: Open the browser");
  await expect(page.getByRole("button",{name:"Open browser"})).toHaveCount(0);
  await page.getByRole("button",{name:`Schedules for ${name}`}).click();
  await panel.getByRole("button",{name:"See bot’s screen"}).click();
  const screen = page.getByRole("dialog");
  await expect(screen).toBeVisible();
  await screen.getByRole("button",{name:"Open browser"}).click();
  const opened = screen.getByRole("region",{name:"Browser session"});
  await expect(opened.getByRole("img", { name: "Browser live view" })).toBeVisible();
  await expect(screen.getByRole("combobox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await panel.getByRole("button", { name: "Close schedules" }).click();
  await send(page, "A text-only follow-up");
  await expect(page.getByTestId("assistant-reply").last()).toContainText("A text-only follow-up");
  await page.getByRole("button", { name: `Schedules for ${name}` }).click();
  await panel.getByRole("button", { name: "See bot’s screen" }).click();
  await expect(opened.getByRole("img", { name: "Browser live view" })).toBeVisible();
  const control = opened.getByRole("button", { name: "Take control" });
  const dialogBox = await screen.boundingBox();
  const controlBox = await control.boundingBox();
  expect(dialogBox?.width).toBeGreaterThanOrEqual((page.viewportSize()?.width ?? 0)-2);
  expect(controlBox!.y + controlBox!.height).toBeGreaterThan(dialogBox!.y + dialogBox!.height - 85);
  await capture(page,"browser-screen.png");
  await control.click();
  await expect(opened.getByText("You have control")).toBeVisible();
  await opened.getByRole("button", { name: "Sign in to demo account" }).click();
  await opened.getByRole("button", { name: "Hand back" }).click();
  const screenshot = page.waitForResponse((response) => response.url().endsWith("/screenshot") && response.request().method() === "POST");
  await opened.getByRole("button", { name: "Screenshot" }).click();
  const artifact = await (await screenshot).json() as { id: string };
  await expect(opened.getByRole("img", { name: "Browser screenshot" })).toBeVisible();
  await opened.getByRole("button", { name: "Close browser" }).click();
  await opened.getByRole("button", { name: "Open replay" }).click();
  await expect(opened.getByRole("img", { name: "Browser replay frame" })).toBeVisible();
  await capture(page, "browser-replay.png");
  const denied = await request.get(`http://127.0.0.1:3001/api/loomy/artifacts/${artifact.id}`, { headers: { Authorization: "Bearer fixture-bob" } });
  expect(denied.status()).toBe(404);
  await page.reload();
  await page.getByRole("button",{name:`Schedules for ${name}`}).click();
  await page.getByRole("button",{name:"See bot’s screen"}).click();
  await expect(page.getByRole("dialog").getByRole("img", { name: "Browser screenshot" })).toBeVisible();
});

test("fixture inbox connection persists, and sign-out protects the conversation route", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Inbox assistant");
  const address = page.url();
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Connect apps" });
  await panel.getByRole("button", { name: "Connect demo inbox" }).click();
  await expect(panel.getByText("Demo inbox · connected", {exact:true})).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  await expect(panel.getByText("Demo inbox · connected", {exact:true})).toBeVisible();
  await panel.getByRole("button", { name: "Read inbox" }).click();
  await expect(panel.getByText("Welcome to the demo inbox")).toBeVisible();
  await panel.getByRole("button", { name: "Close connections" }).click();
  await page.getByRole("button", { name: "Profile" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("link", { name: "Get started" }).first()).toBeVisible();
  await page.goto(address);
  await expect(page.getByRole("button", { name: "Continue as Alice" })).toBeVisible();
});

test("reload and bot switches show the complete history at the bottom on the first frame", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 650 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await signIn(page);
  const names = ["Notes archive", "Travel archive"];
  for (const name of names) {
    await createBot(page, name);
    await send(page, Array.from({ length: 28 }, (_, i) => `Line ${i + 1}`).join("\n"));
    await expect(page.getByTestId("assistant-reply")).toHaveCount(1);
    await expect(page.getByTestId("turn-activity")).toHaveCount(0);
    await send(page, `Latest in ${name}`);
    await expect(page.getByTestId("assistant-reply")).toHaveCount(2);
    await expect(page.getByTestId("turn-activity")).toHaveCount(0);
  }

  // Capture the first visible frame of each transcript, before late replies can move it.
  await page.addInitScript(() => {
    function measureHistory() {
      const log = document.querySelector<HTMLElement>('[role="log"] > div');
      if (log && !log.dataset.openingGap && log.querySelector("article") && log.checkVisibility({ visibilityProperty: true })) {
        log.dataset.openingGap = String(log.scrollHeight - log.clientHeight - log.scrollTop);
        log.dataset.openingHeight = String(log.scrollHeight);
        log.dataset.openingReplies = String(log.querySelectorAll('[data-testid="assistant-reply"]').length);
      }
      requestAnimationFrame(measureHistory);
    }
    requestAnimationFrame(measureHistory);
  });
  async function checkOpening(name: string) {
    const chat = page.getByRole("region", { name: `Chat with ${name}` });
    const scroller = chat.getByRole("log").locator(":scope > div").first();
    await expect(chat.getByTestId("assistant-reply").last()).toHaveText(`I received your message: Latest in ${name}`);
    await expect(scroller).toHaveAttribute("data-opening-gap", /^[01]$/);
    await expect(scroller).toHaveAttribute("data-opening-replies", "2");
    expect(await scroller.evaluate(el => el.scrollHeight - Number(el.dataset.openingHeight))).toBe(0);
  }
  await page.reload();
  await checkOpening(names[1]);
  for (const name of names) {
    await page.getByRole("link", { name: new RegExp(name) }).click();
    await checkOpening(name);
  }
});

test("older pages keep the visible message steady and cached bot switches work before refresh", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 650 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await signIn(page);
  await createBot(page, "Other notebook");
  await createBot(page, "Paged notebook");
  const botId = new URL(page.url()).pathname.split("/").at(-1)!;
  const history = Array.from({ length: 45 }, (_, i) => ({
    id: String(i), botId, prompt: `Note ${i}`, status: "completed", createdAt: new Date(i).toISOString(),
    events: [{ id: i + 1, runId: String(i), type: "text", text: `Reply ${i}. ${"A line of text. ".repeat(i % 7)}` }],
  }));
  const older: string[] = [];
  let releaseOlder!: () => void;
  const waitOlder = new Promise<void>(resolve => { releaseOlder = resolve; });
  let releaseRefresh!: () => void;
  const waitRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
  let holdRefresh = false;
  let openings = 0;
  await page.route(`**/bots/${botId}/history*`, async route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has("after")) {
      if (holdRefresh) await waitRefresh;
      return route.fulfill({ json: { runs: history.slice(Number(query.get("after")) + 1) } });
    }
    const before = query.get("before");
    if (before) {
      older.push(before);
      await waitOlder;
    } else openings++;
    const end = Number(before ?? history.length);
    const runs = history.slice(Math.max(0, end - 20), end);
    return route.fulfill({ json: { runs, before: end > 20 ? runs[0].id : undefined, previousCreatedAt: history[end - 21]?.createdAt } });
  });
  await page.reload();
  const log = page.getByRole("log");
  const scroller = log.locator(":scope > div").first();
  const rows = log.getByRole("article");
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toHaveId("run-25");
  await expect(rows.last()).toHaveId("run-44");
  await scroller.evaluate(el => { el.scrollTop = 330; });
  await expect.poll(() => older).toEqual(["25"]);
  // Keep reading while the request is pending. Sample every frame including the prepend.
  await scroller.evaluate(el => { el.scrollTop = 130; });
  const anchor = log.locator("#run-26");
  const top = await anchor.evaluate(el => {
    const start = el.getBoundingClientRect().top;
    let frames = 0;
    function sample() {
      if (!el.isConnected) return;
      if (Math.abs(el.getBoundingClientRect().top - start) > 1) el.setAttribute("data-jumped", "true");
      if (document.getElementById("run-5") && ++frames === 4) el.setAttribute("data-sampled", "true");
      else requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
    return start;
  });
  releaseOlder();
  await expect(rows).toHaveCount(40);
  await expect(anchor).toHaveAttribute("data-sampled", "true");
  await expect(anchor).not.toHaveAttribute("data-jumped", "true");

  await page.getByRole("link", { name: /Other notebook/ }).click();
  await expect(page.getByRole("heading", { name: "Say hello to Other notebook" })).toBeVisible();
  holdRefresh = true;
  await page.getByRole("link", { name: /Paged notebook/ }).click();
  await expect(rows).toHaveCount(40);
  expect(Math.abs(await anchor.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(1);
  expect(openings).toBe(1);
  history.push({ ...history[44], id: "45", prompt: "Scheduled note", events: [
    { id: 46, runId: "45", type: "text", text: "New while away" },
  ] });
  releaseRefresh();
  await expect(rows.last()).toContainText("New while away");
  expect(Math.abs(await anchor.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 740 });
  await scroller.evaluate(el => { el.scrollTop = 100; });
  await expect(rows).toHaveCount(46);
  await expect(rows.first()).toHaveId("run-0");
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await expect(rows.first()).toBeInViewport();
  expect(older).toEqual(["25", "5"]);
  await page.reload();
  await expect(rows).toHaveCount(20);
  expect(openings).toBe(2);
});

test("long chat bubbles stay separated and the hidden transcript scrollbar still scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 650 });
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  await createBot(page, "Transcript assistant", "Blue");
  const lines = Array.from({ length: 18 }, (_, index) => `Message line ${index + 1}`);
  const prompt = [...lines, "LongUnbrokenText".repeat(15)].join("\n");
  await send(page, prompt);

  const transcript = page.getByRole("log");
  const firstRun = transcript.locator("article").first();
  const reply = firstRun.getByTestId("assistant-reply");
  const user = firstRun.locator(".is-user > div");
  await expect(reply).toBeVisible();
  await expect(transcript.getByTestId("turn-activity")).toHaveCount(0);
  await expect(transcript.locator("article [data-shape]")).toHaveCount(0);
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(user).toHaveCSS("--chat-avatar-color", "#1f7cf2");
  const blueTint = await user.evaluate((bubble) => getComputedStyle(bubble).backgroundColor);
  const replyColor = await reply.evaluate((bubble) => getComputedStyle(bubble).backgroundColor);

  const scroller = transcript.locator(":scope > div").first();
  await expect(scroller).toHaveCSS("scrollbar-width", "none");
  const distanceFromBottom = () => scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  await expect.poll(distanceFromBottom).toBeLessThan(2);
  await expect(user).toHaveCSS("font-size", "15px");
  await expect(reply).toHaveCSS("font-size", "15px");
  await transcript.hover();
  await page.mouse.wheel(0, -400);
  const latest = page.getByRole("button", { name: "Scroll to latest message" });
  await expect(latest).toBeVisible();
  await expect.poll(distanceFromBottom).toBeGreaterThan(50);
  await latest.click();
  await expect.poll(distanceFromBottom).toBeLessThan(2);
  await expect(latest).toHaveCount(0);

  await send(page, "Could you summarize that in a sentence?");
  const followUp = transcript.locator(".is-user > div").last();
  await expect(transcript.getByTestId("assistant-reply")).toHaveCount(2);
  await expect(transcript.getByTestId("turn-activity")).toHaveCount(0);

  async function checkBubbleLayout(widthFraction: number) {
    // Read all positions in one frame while the transcript may still be scrolling.
    const { row, right, left, next } = await firstRun.evaluate((article) => ({
      row: article.getBoundingClientRect().toJSON(),
      right: article.querySelector(".is-user > div")!.getBoundingClientRect().toJSON(),
      left: article.querySelector('[data-testid="assistant-reply"]')!.getBoundingClientRect().toJSON(),
      next: article.nextElementSibling!.querySelector(".is-user > div")!.getBoundingClientRect().toJSON(),
    }));
    const widthLimit = row.width * widthFraction;
    expect(right.width).toBeCloseTo(widthLimit, 0);
    expect(left.width).toBeCloseTo(widthLimit, 0);
    expect(right.x).toBeGreaterThan(left.x + 20);
    expect(left.x).toBeCloseTo(row.x, 0);
    expect(right.x + right.width).toBeCloseTo(row.x + row.width, 0);
    expect(left.y - (right.y + right.height)).toBeGreaterThanOrEqual(16);
    expect(next.y - (left.y + left.height)).toBeGreaterThanOrEqual(16);
    expect(await scroller.evaluate((element) => element.scrollWidth)).toBe(await scroller.evaluate((element) => element.clientWidth));
  }

  await checkBubbleLayout(0.82);
  await editBot(page, "Transcript assistant");
  const settings = page.getByRole("dialog");
  await settings.getByRole("radio", { name: "Orange", exact: true }).click();
  await settings.getByRole("button", { name: "Save settings" }).click();
  await expect(user).toHaveCSS("--chat-avatar-color", "#ff6a1a");
  await expect(user).not.toHaveCSS("background-color", blueTint);
  await expect(user).not.toHaveCSS("background-color", "rgb(255, 106, 26)");
  const orangeTint = await user.evaluate((bubble) => getComputedStyle(bubble).backgroundColor);
  await expect(followUp).toHaveCSS("background-color", orangeTint);
  await expect(reply).toHaveCSS("background-color", replyColor);
  await page.setViewportSize({ width: 1420, height: 760 });
  await expect(firstRun).toHaveCSS("width", "864px");
  await checkBubbleLayout(0.82);
  await capture(page, "chat-bubbles-wide.png");
  const title = page.getByRole("button", { name: "Schedules for Transcript assistant" });
  async function checkFloatingTitle() {
    const box = (await title.boundingBox())!;
    const log = (await transcript.boundingBox())!;
    expect(box.x + box.width / 2).toBeCloseTo(log.x + log.width / 2, 0);
    expect(box.y).toBeGreaterThanOrEqual(log.y);
    expect(box.y + box.height).toBeLessThan(log.y + 80);
  }
  await expect(page.getByRole("button", { name: "Bot settings" })).toHaveCount(0);
  await checkFloatingTitle();
  await title.click();
  await expect(page.getByRole("complementary", { name: "Schedules" }).getByText("No schedules")).toBeVisible();
  await checkFloatingTitle();
  await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });

  async function checkPaletteContrast() {
    const contrasts = await user.evaluate((bubble, colors) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const weights = [0.2126, 0.7152, 0.0722];
      function luminance(color: string) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const rgb = context.getImageData(0, 0, 1, 1).data.slice(0, 3);
        return Array.from(rgb, (value) => value / 255).reduce((total, channel, index) =>
          total + weights[index] * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4), 0);
      }

      // Exercise the rendered theme styles for each avatar color without changing the saved bot.
      const style = (bubble as HTMLElement).style;
      try {
        return colors.map(({ name, value }) => {
          style.setProperty("--chat-avatar-color", value);
          const { backgroundColor, color } = getComputedStyle(bubble);
          const background = luminance(backgroundColor);
          const foreground = luminance(color);
          const ratio = (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
          return { name, ratio };
        });
      } finally {
        style.removeProperty("--chat-avatar-color");
      }
    }, avatarColors);
    for (const { name, ratio } of contrasts) expect(ratio, name).toBeGreaterThanOrEqual(4.5);
  }

  await checkPaletteContrast();
  await capture(page, "chat-bubbles.png");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect(user).not.toHaveCSS("background-color", orangeTint);
  await checkPaletteContrast();
  await capture(page, "chat-bubbles-light.png");
  await page.getByRole("button", { name: "Close schedules" }).click();
  await page.setViewportSize({ width: 360, height: 720 });
  await checkBubbleLayout(0.9);
  await capture(page, "chat-bubbles-mobile.png");
});

test("only the hovered avatar reacts across sign-in, bot list, chat and schedules", async ({ page }) => {
  // Disable idle bobbing and blinking so only a targeted gaze changes the bitmap.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/sign-in");
  const mascots = page.locator("main img[src*='/mascots/loomy-']");
  await expect(page.locator(".loomy-mark")).toHaveCSS("background-image", /loomy\.svg/);
  await expect(mascots).toHaveCount(2);
  await expect(mascots.first()).toHaveAttribute("src", "/mascots/loomy-wink.png");
  await expect(mascots.last()).toHaveAttribute("src", "/mascots/loomy-cheer.png");
  await expect(mascots.last()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  async function checkMovement(avatar: Locator, neighbors: Locator[] = []) {
    await avatar.scrollIntoViewIfNeeded();
    const frame = (item: Locator) => item.locator("canvas").evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
    const others = () => Promise.all(neighbors.map(frame));
    const box = (await avatar.boundingBox())!;
    const y = box.y + box.height / 2;
    const idle = await frame(avatar);
    const before = await others();
    await page.mouse.move(box.x + 2, y);
    await expect.poll(() => frame(avatar)).not.toBe(idle);
    const left = await frame(avatar);
    await page.mouse.move(box.x + box.width - 2, y);
    await expect.poll(() => frame(avatar)).not.toBe(left);
    await expect(avatar.locator(":scope > div")).toHaveCSS("transform", "none");
    expect(await others()).toEqual(before);
    await page.mouse.move(1, 1);
    await expect.poll(() => frame(avatar)).toBe(idle);
    expect(await others()).toEqual(before);
  }

  await page.setViewportSize({ width: 1100, height: 700 });
  await capture(page, "sign-in-avatars.png");
  await signIn(page);
  await createBot(page, "Neighbor");
  const name = "Pointer assistant";
  await createBot(page, name, "Blue");
  const listAvatar = page.getByRole("navigation", { name: "Bots" }).getByRole("link", { name: new RegExp(name) }).locator("[data-shape]");
  await expect(listAvatar).toHaveCSS("width", "48px");
  const neighbor = page.getByRole("link", { name: /Neighbor/ }).locator("[data-shape]");
  const header = page.getByRole("button", { name: `Schedules for ${name}` });
  await header.click();
  const panelAvatar = page.getByRole("complementary", { name: "Schedules" }).locator("[data-shape]");
  await expect(panelAvatar).toHaveCSS("width", "88px");
  const center = page.getByRole("log").locator("[data-shape]");
  await checkMovement(listAvatar, [neighbor, center, panelAvatar]);
  await checkMovement(panelAvatar, [neighbor, center, listAvatar]);
  await checkMovement(center, [neighbor, listAvatar, panelAvatar]);
  await expect(header.locator("[data-shape] > div")).toHaveCSS("transform", "none");
  await capture(page, "sidebar-avatar.png");

  // With normal motion the face should turn horizontally and vertically inside its fixed box.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const box = (await panelAvatar.boundingBox())!;
  const eyes = () => panelAvatar.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const { width, height } = canvas;
    const { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
    let x = 0, y = 0, count = 0;
    // The default bot has dark eyes on a blue body.
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 200 || data[i + 2] > 60) continue;
      x += (i / 4) % width;
      y += Math.floor(i / 4 / width);
      count++;
    }
    return { x: x / count + canvas.offsetLeft, y: y / count + canvas.offsetTop };
  });
  await page.mouse.move(box.x + 3, box.y + 3);
  await page.waitForTimeout(900); // Let the turn settle before sampling the first pose.
  const upperLeft = await eyes();
  await page.mouse.move(box.x + box.width - 3, box.y + box.height - 3);
  await expect.poll(async () => (await eyes()).x - upperLeft.x).toBeGreaterThan(5);
  await expect.poll(async () => (await eyes()).y - upperLeft.y).toBeGreaterThan(3);
  await expect(panelAvatar.locator(":scope > div")).toHaveCSS("transform", "none");
});

test("animated avatar materials, persistence, pointer gaze and run states", async ({ page }) => {
  test.setTimeout(240_000); // Software WebGL can be slower than a user’s GPU.
  await signIn(page);
  const name = "Research assistant";
  const nav = page.getByRole("navigation", { name: "Bots" });
  await nav.getByRole("button", {name:"New bot",exact:true}).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name", {exact:true}).fill(name);
  await dialog.getByLabel("Instructions", {exact:false}).fill("Summarize information clearly and cite sources.");
  await dialog.getByRole("radio", {name:"Pink",exact:true}).click();
  await dialog.getByRole("radio", {name:"Cat",exact:true}).click();
  const preview = dialog.getByTestId("avatar-preview");
  const frame = () => preview.locator("canvas, svg").first().evaluate((element) => element instanceof HTMLCanvasElement ? element.toDataURL() : element.outerHTML);
  // Reduced motion removes idle bobbing, making the change from pointer gaze observable.
  async function checkPointer() {
    const box = (await preview.locator("[data-shape]").boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.waitForTimeout(120); // Allow the material to paint the first gaze.
    const firstFrame = await frame();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    await expect.poll(frame).not.toBe(firstFrame);
  }
  await checkPointer();
  await dialog.getByRole("radio", {name:"Fluffy",exact:true}).click();
  await expect(dialog.getByRole("radio", {name:"Fluffy",exact:true})).toBeChecked();
  await expect(preview.locator('[data-shape="cat"][data-material="fluffy"] canvas')).toBeVisible();
  await checkPointer();
  await capture(page,"avatar-create.png");
  await dialog.getByRole("button",{name:"Create bot",exact:true}).click();
  await expect(page.getByRole("heading",{name,exact:true})).toBeVisible();
  await expect(nav.getByRole("link",{name:new RegExp(name)}).locator('[data-shape="cat"][data-material="fluffy"]')).toBeVisible();
  await createBot(page,"Daily planner");
  await nav.getByRole("link",{name:new RegExp(name)}).click();
  await expect(page.getByRole("heading",{name,exact:true})).toBeVisible();
  await capture(page,"avatar-picker.png");
  await editBot(page, name);
  await expect(dialog.getByRole("radio",{name:"Cat",exact:true})).toBeChecked();
  await expect(dialog.getByRole("radio",{name:"Pink",exact:true})).toBeChecked();
  await expect(dialog.getByRole("radio",{name:"Fluffy",exact:true})).toBeChecked();
  await dialog.getByRole("radio",{name:"Teal",exact:true}).click();
  await dialog.getByRole("radio",{name:"Rocket",exact:true}).click();
  await dialog.getByRole("radio",{name:"Glass",exact:true}).click();
  await expect(preview.locator('[data-shape="rocket"][data-material="glass"] canvas')).toBeVisible();
  await checkPointer();
  await capture(page,"avatar-editor.png");
  await dialog.getByRole("button",{name:"Save settings",exact:true}).click();
  await page.reload();
  await expect(nav.getByRole("link",{name:new RegExp(name)}).locator('[data-shape="rocket"][data-color="#14b3a5"][data-material="glass"]')).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await send(page,"Hello, Loomy!");
  const thinking = page.locator('[data-testid="turn-activity"][data-activity-state="thinking"] [data-shape="rocket"][data-material="glass"]').locator("canvas, svg").first();
  await expect(thinking).toBeVisible();
  await expect(page.getByTestId("turn-activity")).toContainText(/Thinking|Getting ready/);
  await capture(page,"avatar-thinking.png");
  const working = page.locator('[data-shape="rocket"][data-state="working"][data-material="glass"]').locator("canvas, svg").first();
  await expect(working).toBeVisible();
  await expect(page.getByTestId("assistant-reply")).toHaveText("I received your message: Hello, Loomy!");
  await expect(page.getByTestId("turn-activity")).toHaveCount(0);
  await send(page,"/approve Review the demo draft");
  const approval=page.getByRole("region",{name:"Approval required"});
  await expect(approval).toBeVisible();
  await expect(page.locator('[data-shape="rocket"][data-state="waiting"]')).toBeVisible();
  const activity = page.getByTestId("turn-activity");
  const initialLook = await activity.getAttribute("data-look");
  await expect.poll(() => activity.getAttribute("data-look")).not.toBe(initialLook);
  await approval.getByRole("button",{name:"Deny"}).click();
  await expect(page.locator('[data-shape="rocket"][data-state="waiting"]')).toHaveCount(0);
});

test("desktop search shares the header with New bot and clears on Escape", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  await createBot(page, "Desktop assistant");
  const nav = page.getByRole("navigation", { name: "Bots" });
  const toggle = nav.getByRole("button", { name: "Search bots" });
  const add = nav.getByRole("button", { name: "New bot" });
  const search = nav.getByRole("searchbox");
  await expect(search).toBeHidden();
  const box = (await toggle.boundingBox())!;
  expect(box.y).toBeLessThan(30);
  expect(await add.boundingBox()).toMatchObject({ y: box.y, width: box.width, height: box.height });
  await capture(nav, "desktop-bots.png");
  await toggle.click();
  await expect(search).toBeFocused();
  await search.fill("missing-bot");
  await expect(nav.getByText("No matching bots")).toBeVisible();
  await search.press("Escape");
  await expect(toggle).toBeFocused();
  await expect(search).toBeHidden();
  await expect(nav.getByRole("link", { name: /Desktop assistant/ }).and(nav.locator('[aria-current="page"]'))).toBeVisible();
});

test.describe("mobile navigation", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  async function swipe(client: CDPSession, x: number, y: number, dx: number, dy: number) {
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 5; i++) {
      await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx * i / 5, y: y + dy * i / 5 }] });
    }
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  test("swiping a message inward replies without opening the sidebar or schedules", async ({page}) => {
    await signIn(page);
    await createBot(page, "Gesture assistant");
    await send(page, "Choose a notebook");
    const assistant = page.getByTestId("assistant-reply");
    await expect(assistant).toHaveText("I received your message: Choose a notebook");
    const client = await page.context().newCDPSession(page);
    const draft = page.getByRole("textbox", {name:"Message"});
    const preview = page.getByRole("region", {name:"Replying to"});
    await draft.fill("Unsent draft");
    await draft.blur();
    const box = (await assistant.boundingBox())!;
    const x = box.x + 70, y = box.y + box.height / 2;
    await swipe(client, x, y, 30, 0);
    await swipe(client, x, y, 10, 100);
    await expect(preview).toHaveCount(0);
    await swipe(client, x, y, 110, 4);
    await expect(preview).toContainText("Gesture assistant");
    await expect(page.getByRole("navigation", { name:"Bots" })).toBeHidden();
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("Unsent draft");
    await capture(page, "swipe-reply.png");

    const user = (await page.locator(".is-user .chat-bubble").boundingBox())!;
    await swipe(client, user.x + user.width / 2, user.y + user.height / 2, -110, 0);
    await expect(preview).toContainText("You");
    await expect(preview).not.toContainText("Gesture assistant");
    await expect(page.getByRole("complementary", {name:"Schedules"})).toBeHidden();
    await page.getByRole("button", {name:"Cancel reply"}).tap();
    await expect(draft).toHaveValue("Unsent draft");
  });

  test("swipe between chat and bot search, then dismiss apps", async ({ page }) => {
    const client = await page.context().newCDPSession(page);
    await signIn(page);
    await createBot(page, "Pocket assistant");
    const chatUrl = page.url();
    const nav = page.getByRole("navigation", { name: "Bots" });
    const draft = page.getByRole("textbox", { name: "Message" });
    await draft.fill("Unsent draft");
    await page.evaluate(() => {
      navigator.vibrate = (pattern) => {
        if (pattern !== 0) document.body.dataset.vibrated = "true";
        return true;
      };
    });
    await swipe(client, 70, 300, 5, 140);
    await expect(nav).toBeHidden();
    const details = page.getByRole("complementary", { name: "Schedules" });
    await swipe(client, 310, 300, -190, 0);
    await expect(details).toBeVisible();
    expect(await details.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
    await expect(draft).toBeHidden();
    await swipe(client, 40, 300, 200, 5);
    await expect(details).toBeHidden();
    await expect(nav).toBeHidden();
    await expect(draft).toHaveValue("Unsent draft");
    await page.getByRole("button", { name: "Schedules for Pocket assistant" }).tap();
    await details.getByRole("button", { name: "Close schedules" }).tap();
    await expect(draft).toHaveValue("Unsent draft");
    await swipe(client, 40, 300, 200, 5);
    await expect(nav).toBeVisible();
    await expect(page.locator("body")).toHaveAttribute("data-vibrated", "true");
    await expect(page).toHaveURL(chatUrl);
    expect((await nav.boundingBox())?.width).toBe(390);
    await expect(draft).toBeHidden();
    await capture(page, "mobile-bots.png");
    const pocket = nav.getByRole("link", { name: /Pocket assistant/ });
    await pocket.scrollIntoViewIfNeeded();
    const row = (await pocket.boundingBox())!;
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: row.x + 80, y: row.y + 20 }] });
    const edit = page.getByRole("menuitem", { name: "Edit bot" });
    await expect(edit).toBeVisible();
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await edit.tap();
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Pocket assistant");
    await page.keyboard.press("Escape");
    await expect(nav).toBeVisible();
    const search = nav.getByRole("searchbox");
    const profile = nav.getByRole("button", { name: "Profile" });
    const add = nav.getByRole("button", { name: "New bot" });
    expect(await profile.boundingBox()).toMatchObject({ x: 12, y: 12 });
    await expect(nav.getByRole("button", { name: "Close navigation" })).toHaveCount(0);
    expect(await add.boundingBox()).toMatchObject({ x: 334, y: 12 });
    const bottom = (await search.boundingBox())!;
    expect(bottom.y + bottom.height).toBeGreaterThan(820);
    expect((await nav.getByRole("button", { name: "Connections" }).boundingBox())?.y).toBe(bottom.y);
    await profile.click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await page.keyboard.press("Escape");
    await search.fill("missing-bot");
    await expect(nav.getByText("No matching bots")).toBeVisible();
    await search.fill("POCKET");
    await nav.getByRole("link", { name: /Pocket assistant/ }).and(nav.locator('[aria-current="page"]')).click();
    await expect(draft).toHaveValue("Unsent draft");
    await page.getByRole("button", { name: "Open navigation" }).click();
    await nav.getByRole("button", { name: "Connections" }).click();
    const dialog = page.getByRole("dialog", { name: "Connect apps" });
    await expect(dialog.getByText(/Demo inbox/)).toBeVisible();
    await expect(dialog).toHaveCSS("transform", "none");
    await capture(page, "mobile-apps.png");
    const bounds = (await dialog.boundingBox())!;
    expect(bounds.width).toBe(390);
    expect(bounds.y + bounds.height).toBeCloseTo(844, 0);
    await swipe(client, 185, bounds.y + 20, 0, 125);
    await expect(dialog).toBeHidden();
    await swipe(client, 300, 340, -180, 0);
    await expect(draft).toHaveValue("Unsent draft");
  });
});

test("Gmail authorization, refresh and disconnect in the app dialog", async ({ page }) => {
  const gmail = { id: "test-gmail", app: "gmail" };
  const connectLink = "https://example.com/authorize";
  let status: "pending" | "connected" | "revoked" = "pending";
  await page.route("**/api/loomy/catalog", (route) => route.fulfill({
    json: [{
      id: "gmail", displayName: "Gmail", toolkitSlug: "gmail",
      description: "Read inbox previews and create approved unsent drafts.", icon: "gmail",
      requiredScopes: [], capabilities: [], enabled: true,
      connections: [{ ...gmail, status, ...(status === "pending" ? { connectLink } : {}) }],
    }],
  }));
  await page.route("**/api/loomy/connections/test-gmail/revoke", (route) => {
    status = "revoked";
    return route.fulfill({ json: { ...gmail, status: "revoked" } });
  });
  await signIn(page);
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect apps" });
  await expect(dialog.getByRole("link", { name: "Authorize Gmail" })).toHaveAttribute("href", connectLink);
  status = "connected";
  await dialog.getByRole("button", { name: "Check connection" }).click();
  await expect(dialog.getByText("1 connected")).toBeVisible();
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await expect(dialog.getByRole("button", { name: "Connect Gmail" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("attach, paste, drop and reopen private chat images", async ({page}) => {
  await signIn(page);
  await createBot(page, "Photos");
  const input = page.locator('input[type="file"]');
  const image = {name:"sample.png",mimeType:"image/png",buffer:await page.screenshot()};
  await input.setInputFiles(Array(11).fill(image));
  await expect(page.getByRole("region", {name:"Chat with Photos"}).getByRole("alert")).toContainText("10 images");
  await input.setInputFiles(image);
  const box = page.getByRole("textbox",{name:"Message"});
  await box.evaluate((element,bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)],"paste.png",{type:"image/png"}));
    element.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
  }, [...image.buffer]);
  await expect(page.getByLabel("Remove image 2")).toBeVisible();
  await box.evaluate((element,bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)],"drop.png",{type:"image/png"}));
    element.dispatchEvent(new DragEvent("drop",{dataTransfer:data,bubbles:true,cancelable:true}));
  }, [...image.buffer]);
  await page.getByLabel("Remove image 3").click();
  await page.getByRole("button",{name:"Send message"}).click();
  await expect(page.getByRole("img",{name:"Attachment 2"})).toBeVisible();
  await page.reload();
  await page.getByLabel("Open image 1").click();
  await expect(page.getByRole("dialog").getByRole("img",{name:"Attached image"})).toBeVisible();
});

test("profile settings show rolling usage on desktop and mobile", async ({page}) => {
  await signIn(page);
  await page.getByRole("button", {name:"Profile"}).click();
  await page.getByRole("menuitem", {name:"Settings"}).click();
  await expect(page.getByText("No usage in the last 7 days.")).toBeVisible();
  await page.keyboard.press("Escape");
  const now = Date.now();
  await page.route("**/api/loomy/usage", route => route.fulfill({json:{
    percent:25, nextRecovery:now + 3600000,
    days:[8, 10, 24, 6, 30, 18, 4].map((weight, i) => ({end:now-(6-i)*86400000, percent:weight/4})),
    bots:[{id:"one", name:"Research", percent:18}, {id:"two", name:"Writer", percent:7}],
  }}));
  for (const width of [1280, 390]) {
    await page.setViewportSize({width, height:800});
    await page.getByRole("button", {name:"Profile"}).click();
    await page.getByRole("menuitem", {name:"Settings"}).click();
    const dialog = page.getByRole("dialog", {name:"Settings"});
    await expect(dialog.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
    await dialog.getByRole("tab", { name: "Notifications" }).click();
    await expect(dialog.getByText(/Get alerts when/)).toBeVisible();
    await dialog.getByRole("tab", { name: "Usage" }).click();
    const progress = dialog.getByRole("progressbar", {name:"Weekly usage"});
    await expect(progress).toHaveAttribute("aria-valuenow", "25");
    await expect(progress).toHaveAttribute("aria-valuemax", "100");
    await expect(dialog.getByText(/More usage available in 1h/)).toBeVisible();
    await expect(dialog.getByText("7.5%", {exact:true})).toBeVisible();
    expect(await dialog.ariaSnapshot()).not.toMatch(/tokens|4,000,000/i);
    await capture(dialog, "usage-" + width + ".png");
    await dialog.getByRole("button", {name:"By bot"}).click();
    await expect(dialog.getByText("Research")).toBeVisible();
    await expect(dialog.getByText("18%", {exact:true})).toBeVisible();
    await dialog.getByRole("button", {name:"By day"}).click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
});

test("answer a pending question after reload and keep the response in the same turn", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Questions");
  await send(page, "/ask Would you like a shorter summary?");
  const card = page.getByRole("form", { name: "Answer question" });
  await expect(card).toBeVisible();
  const resumed = page.waitForRequest("**/runs/*/events?cursor=*");
  await page.reload();
  await expect(card.getByText("Would you like a shorter summary?")).toBeVisible();
  expect(Number((await resumed).headers()["last-event-id"])).toBeGreaterThan(0);
  await capture(card, "question.png");
  const draft = page.getByRole("textbox", { name:"Message" });
  await draft.fill("Unsent draft");
  const yes = card.getByRole("button", { name:"Yes", exact:true });
  await yes.focus();
  await yes.press("ArrowDown");
  await expect(card.getByRole("button", { name:"No", exact:true })).toBeFocused();
  await page.keyboard.press("2");
  await expect(page.getByTestId("assistant-reply")).toHaveText("You chose No");
  await expect(draft).toHaveValue("Unsent draft");
  await page.reload();
  await expect(page.getByTestId("assistant-reply")).toHaveText("You chose No");
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("article").getByText("No", { exact:true })).toBeVisible();
});

test("multiple choices and typed answers work on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await createBot(page, "Choices");
  const card = page.getByRole("form", { name:"Answer question" });
  await send(page, "/ask many What should the daily briefing include?");
  const submit = card.getByRole("button", { name:"Submit answer" });
  await expect(submit).toBeDisabled();
  for (const name of ["Email","Calendar"]) {
    const choice = card.getByRole("button", { name });
    await choice.click();
    await expect(choice).toHaveAttribute("aria-pressed", "true");
  }
  await card.getByLabel("Custom answer").fill("Weather");
  await capture(card, "question-multiple.png");
  await submit.click();
  await expect(page.getByTestId("assistant-reply")).toHaveText("You chose Email, Calendar, Weather");
  await send(page, "/ask Continue?");
  await card.getByLabel("Custom answer").pressSequentially("Ask in 2 days");
  await card.getByLabel("Custom answer").press("Enter");
  await expect(page.getByTestId("assistant-reply").last()).toHaveText("You chose Ask in 2 days");
});

test("dictation inserts after stop, cancels locally and never sends", async ({page}) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const source = context.createOscillator();
      const output = context.createMediaStreamDestination();
      const gain = context.createGain();
      gain.gain.value = 0.12;
      source.connect(gain).connect(output);
      source.start();
      return output.stream;
    };
  });
  await signIn(page);
  await createBot(page, "Dictation");
  const input = page.getByRole("textbox", {name:"Message"});
  const start = page.getByRole("button", {name:"Start dictation"});
  const stop = page.getByRole("button", {name:"Stop dictation"});
  let uploads = 0;
  page.on("request", req => { if (req.url().endsWith("/dictate")) uploads++; });
  await input.fill("Tomorrow");
  await capture(page.locator("form").filter({has:input}), "mic.png");
  await start.click();
  await expect(stop).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(start).toBeVisible();
  await expect(input).toHaveValue("Tomorrow");
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0));
  await start.click();
  await expect(stop).toBeVisible();
  await expect(page.getByRole("button", {name:"Send message"})).toBeDisabled();
  await expect(input).toHaveValue("Tomorrow");
  await page.waitForTimeout(850); // Capture several frames with the real MediaRecorder.
  await capture(page.locator("form").filter({has:stop}), "recording.png");
  expect(uploads).toBe(0);
  await stop.click();
  await expect(input).toHaveValue("Check my calendar Tomorrow");
  expect(uploads).toBe(1);
  await expect(input).toBeEditable();
  await expect(page.locator("article")).toHaveCount(0);
  await page.setViewportSize({width:360, height:780});
  await input.fill("");
  await start.click();
  await expect(stop).toBeInViewport();
  const cancel = page.getByRole("button", {name:"Cancel dictation"});
  await expect(cancel).toBeInViewport();
  expect(await stop.evaluate(button => button.closest("form")!.scrollWidth <= button.closest("form")!.clientWidth)).toBe(true);
  await cancel.click();
  await expect(input).toHaveValue("");
  expect(uploads).toBe(1);
  await input.fill("Keep my draft");
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
  });
  await start.click();
  await expect(page.getByText("Allow microphone access to dictate.")).toBeVisible();
  await expect(input).toHaveValue("Keep my draft");
});

test("Doodle ignores old artwork preferences and keeps the appearance control on mobile", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("loomy-style", "brush"));
  await signIn(page, "Bob");
  await createBot(page, "Notebook");
  const selected = page.getByRole("link", { name: /Notebook/ });
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(selected).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.locator("html")).toHaveAttribute("data-style", "doodle");
  await expect(page.locator("nav .loomy-mark")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Loomy", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fly the paper plane" })).toBeHidden();
  await expect(page.locator("nav .landscape")).toHaveCSS("background-image", /doodle\.webp/);
  const draft = page.getByRole("textbox", { name: "Message" });
  const picker = page.getByRole("button", { name: /^Appearance:/ });
  await draft.fill("Keep this draft");
  for (const width of [1280, 768, 414, 375, 320]) {
    await page.setViewportSize({ width, height: 740 });
    await expect(draft).toBeInViewport();
    await expect(picker).toBeInViewport();
    await expect(page.getByRole("button", { name: "Send message" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await picker.click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["Light", "Dark", "System"]);
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(draft).toHaveValue("Keep this draft");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-style", "doodle");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(picker).toHaveAccessibleName("Appearance: Dark");
});

test("the paper plane follows the dotted loop and returns without changing chats", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 920 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await signIn(page, "Bob");
  await createBot(page, "Air mail");
  const url = page.url();
  const flight = page.getByRole("button", { name: "Fly the paper plane" });
  const plane = flight.locator("svg > g");
  await flight.scrollIntoViewIfNeeded();
  const rest = (await plane.boundingBox())!;
  await flight.hover();
  await expect.poll(async () => (await plane.boundingBox())!.x).toBeLessThan(rest.x - 15);
  await expect(plane).toHaveCSS("offset-distance", "100%");
  await flight.press("Enter");
  await expect.poll(async () => (await plane.boundingBox())!.x).toBeLessThan(rest.x - 15);
  await expect(page).toHaveURL(url);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(flight).toBeHidden();
  await expect(page.locator("nav .landscape")).toHaveCSS("background-image", /doodle\.webp/);
});

test("refresh mid-answer, queued approval, cancel, quota error and cross-owner event isolation", async ({ page, request }) => {
  await signIn(page);
  await createBot(page, "Reliability bot");
  const botId = new URL(page.url()).pathname.split("/").at(-1)!;
  let postCount = 0;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === `/api/loomy/bots/${botId}/runs`) postCount += 1;
  });

  // Reload mid-stream and verify exactly one reply and one prompt POST.
  await send(page, "Mid-stream check");
  await expect(page.getByText("I received your message:")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("assistant-reply")).toHaveCount(1);
  await expect(page.getByTestId("assistant-reply")).toHaveText("I received your message: Mid-stream check");
  expect(postCount).toBe(1);

  // Queue a second turn behind a pending approval, deny it, and verify both finish cleanly.
  await send(page, "/approve Gate queued turn");
  const approval = page.getByRole("region", { name: "Approval required" });
  await expect(approval).toBeVisible();
  await send(page, "After gate");
  await expect(page.getByText("I received your message: After gate")).toHaveCount(0);
  await approval.getByRole("button", { name: "Deny" }).click();
  await expect(page.getByText("Action denied; nothing was executed.")).toBeVisible();
  await expect(page.getByTestId("assistant-reply").last()).toHaveText("I received your message: After gate");

  // Cancel an active run and send a follow-up turn.
  await send(page, "/approve Cancel pending turn");
  const cancelBtn = page.getByRole("button", { name: "Cancel run" }).last();
  await expect(cancelBtn).toBeVisible();
  await cancelBtn.click();
  await expect(page.getByText("cancelled")).toBeVisible();
  await send(page, "After cancel");
  await expect(page.getByTestId("assistant-reply").last()).toHaveText("I received your message: After cancel");

  // Simulate quota exhaustion on send, confirm visible alert, then verify recovery.
  const quotaMsg = "You’ve used your weekly allowance.";
  await page.route(`**/api/loomy/bots/${botId}/runs`, async (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: quotaMsg }) });
    }
    return route.continue();
  });
  await send(page, "Blocked by quota");
  await expect(page.getByRole("alert").filter({ hasText: "weekly allowance" })).toBeVisible();
  await page.unroute(`**/api/loomy/bots/${botId}/runs`);
  await send(page, "After quota resets");
  await expect(page.getByTestId("assistant-reply").last()).toHaveText("I received your message: After quota resets");

  // Second owner cannot read Alice's SSE stream or JSON snapshot.
  const bobRuns = await request.get(`http://127.0.0.1:3001/api/loomy/bots/${botId}/runs`, { headers: { Authorization: "Bearer fixture-bob" } });
  expect(bobRuns.status()).toBe(404);
  const aliceRuns = await (await request.get(`http://127.0.0.1:3001/api/loomy/bots/${botId}/runs`, { headers: { Authorization: "Bearer fixture-alice" } })).json() as { id: string }[];
  const firstRunId = aliceRuns[0].id;
  expect((await request.get(`http://127.0.0.1:3001/api/loomy/bots/${botId}/runs/${firstRunId}/events`, { headers: { Authorization: "Bearer fixture-bob" } })).status()).toBe(404);
  expect((await request.get(`http://127.0.0.1:3001/api/loomy/bots/${botId}/runs/${firstRunId}/events?format=json`, { headers: { Authorization: "Bearer fixture-bob" } })).status()).toBe(404);
});

test("multi-app catalog search, two simultaneous accounts, revoke and disabled reasons on desktop and mobile", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Apps bot");
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Connect apps" });
  const search = panel.getByRole("searchbox", { name: "Search apps" });
  await expect(search).toBeVisible();
  const initialText = await panel.getByText(/\d+ connected/).textContent();
  const initialCount = Number(/\d+/.exec(initialText ?? "")?.[0] ?? 0);

  await search.fill("Slack");
  await panel.getByRole("button", { name: "Connect Slack" }).click();
  await expect(panel.getByText("Slack · connected", { exact: true })).toBeVisible();

  await search.fill("Notion");
  await panel.getByRole("button", { name: "Connect Notion" }).click();
  await expect(panel.getByText("Notion · connected", { exact: true })).toBeVisible();
  await expect(panel.getByText(`${initialCount + 2} connected`)).toBeVisible();

  // Check mobile viewport shows both connected rows and allows disconnect/reconnect.
  await page.setViewportSize({ width: 390, height: 844 });
  await search.fill("");
  await expect(panel.getByText("Slack · connected", { exact: true })).toBeVisible();
  await panel.locator('[data-app-id="slack"]').getByRole("button", { name: "Disconnect" }).click();
  await expect(panel.getByText("Slack · revoked", { exact: true })).toBeVisible();
  await expect(panel.locator('[data-app-id="slack"]').getByRole("button", { name: "Connect Slack" })).toHaveText("Reconnect");
  await panel.getByRole("button", { name: "Close connections" }).click();

  // Verify disabled reason is displayed when provider credentials are missing.
  await page.route("**/api/loomy/catalog", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{
        id: "gmail", displayName: "Gmail", toolkitSlug: "gmail",
        description: "Read inbox previews.", icon: "gmail", requiredScopes: [], capabilities: [],
        enabled: false, disabledReason: "Connected apps are not configured yet. Add COMPOSIO_API_KEY on the server.",
        connections: [],
      }]),
    });
  });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  await expect(panel.getByText(/COMPOSIO_API_KEY/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Connect Gmail" })).toHaveCount(0);
});

/** Connect fixture accounts through the same Apps dialog used in the product. */
async function connectApps(page: Page, labels: string[]) {
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const apps = page.getByRole("dialog", { name: "Connect apps" });
  for (const label of labels) {
    await apps.getByRole("searchbox", { name: "Search apps" }).fill(label);
    await expect(apps.getByRole("heading", { name: label })).toBeVisible();
    const btn = apps.getByRole("button", { name: `Connect ${label}`, exact: true });
    if (await btn.count()) {
      await btn.click();
      await expect(apps.getByText(`${label} · connected`, { exact: true })).toBeVisible();
    }
  }
  await apps.getByRole("button", { name: "Close connections" }).click();
}

async function connectMeetingApps(page: Page) {
  await connectApps(page, ["Google Calendar", "Google Drive", "Notion"]);
}

test("new GitHub issues can be planned across messages, activated and checked without a one-off write", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Issue notes");
  await connectApps(page, ["GitHub", "Google Docs"]);
  const replies = page.getByTestId("assistant-reply");
  await send(page, "Create a new workflow that creates a Google Doc with headings.");
  await expect(replies.last()).toContainText("trigger");
  await send(page, "connect to github");
  await expect(replies.nth(1)).toContainText("GitHub event");
  await send(page, "github to doc");
  await expect(replies.nth(2)).toContainText("GitHub event");
  await send(page, "upcoming issue not present issue");
  const cards = page.getByTestId("workflow-card");
  await expect(cards).toHaveCount(1);
  await expect(cards.first().getByRole("button", { name: "Activate" })).toBeDisabled();
  await send(page, "https://github.com/acme/loomy");
  await expect(cards).toHaveCount(2);
  const card = cards.last();
  await expect(card.getByLabel("GitHub repository")).toHaveValue("acme/loomy");
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  const document = card.getByRole("button", { name: /^Create document/ });
  const body = card.getByLabel("Text", { exact: true });
  await document.click();
  await expect(body).toHaveValue("# Issue\n{{trigger.title}}\n\n# Description\n{{trigger.body}}\n\n# Source\n{{trigger.url}}");
  const revised = "# Ticket\n{{trigger.title}}\n\n## Details\n{{trigger.body}}\n\n## Link\n{{trigger.url}}";
  await body.fill(revised);
  await expect(card.getByRole("button", { name: "Activate" })).toBeDisabled();
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("status")).toContainText("Saved v3");
  await card.getByRole("button", { name: "Activate" }).click();
  await expect(card.getByRole("status")).toContainText("Workflow active");
  await capture(card, "issue-active.png");
  await page.reload();
  await expect(card.getByRole("button", { name: "Check now" })).toBeEnabled();
  await document.click();
  await expect(body).toHaveValue(revised);
  await card.getByRole("button", { name: "Check now" }).click();
  await expect(replies.last()).toContainText("No new GitHub issues");
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
});

test("F08: a stale tab pins the first of two workflows and cannot overwrite a newer edit", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Versioned briefs");
  await connectMeetingApps(page);
  const cards = page.getByTestId("workflow-card");
  await send(page, 'Every weekday at 9 AM Asia/Kolkata, summarize Calendar meetings and "meeting notes" files in Drive for Notion page first-page-1.');
  await expect(cards).toHaveCount(1);
  await cards.first().getByRole("button", { name: "Activate" }).click();
  await expect(cards.first().getByRole("status")).toContainText("Workflow active");
  await send(page, 'Every weekday at 11 AM Asia/Kolkata, summarize Calendar meetings and "agenda" files in Drive for Notion page second-page-2.');
  await expect(cards).toHaveCount(2);

  const editor = await page.context().newPage();
  await editor.goto(page.url());
  const draft = editor.getByTestId("workflow-card").first();
  await draft.getByRole("button", { name: /Drive search/ }).press("Enter");
  const query = draft.getByLabel("Drive query");
  await expect(query).toHaveValue("meeting notes");
  await query.press("ControlOrMeta+a");
  await query.pressSequentially("revised notes");
  await expect(draft.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  const saved = editor.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/workflows/"));
  await draft.getByRole("button", { name: "Save" }).press("Space");
  const workflowUrl = (await saved).url();
  await expect(draft).toHaveAttribute("data-workflow-version", "2");
  await expect(editor.getByTestId("workflow-card").nth(1)).toHaveAttribute("data-workflow-version", "1");

  const stale = cards.first();
  await expect(stale).toHaveAttribute("data-workflow-version", "1");
  await stale.getByRole("button", { name: /Drive search/ }).click();
  const staleQuery = stale.getByLabel("Drive query");
  await staleQuery.fill("concurrent notes");
  await stale.getByRole("button", { name: "Save" }).click();
  await expect(stale).toContainText(/version mismatch/i);
  await staleQuery.fill("meeting notes");
  const started = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === workflowUrl + "/run");
  await stale.getByRole("button", { name: "Run", exact: true }).click();
  const response = await started;
  expect(response.request().postDataJSON()).toEqual({ version: 1 });
  expect((await response.json()).prompt).toContain("(v1)");
  await expect(page.getByText(/Workflow was updated to v2/).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Approval required" })).toHaveCount(0);
  await expect(cards.nth(1)).toHaveAttribute("data-workflow-version", "1");
  // Wait for the third workflow event card to render after the error event before asserting historical edits.
  await expect(cards).toHaveCount(3);
  const result = cards.last();
  await expect(result).toHaveAttribute("data-workflow-version", "1");
  await result.getByRole("button", { name: /Drive search/ }).click();
  await expect(result.getByLabel("Drive query")).toHaveValue("meeting notes");
  await result.getByLabel("Drive query").fill("historical edit");
  await result.getByRole("button", { name: "Save" }).click();
  await expect(result).toContainText(/version mismatch/i);
  const paused = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === workflowUrl + "/pause");
  await result.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(result.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
  await expect(result).toContainText(/applies to v2/i);
  await expect(result).toHaveAttribute("data-workflow-version", "1");
  await expect(result.getByLabel("Drive query")).toHaveValue("historical edit");
  const pauseResponse = await paused;
  expect((await pauseResponse.json()).version).toMatchObject({
    version: 2,
    nodes: expect.arrayContaining([expect.objectContaining({ id: "drive", config: { query: "revised notes" } })]),
  });
  // Saving AFTER pause must still send expectedVersion: 1 and be rejected instead of overwriting v2 as v3.
  const postPauseSave = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url() === workflowUrl);
  await result.getByRole("button", { name: "Save" }).click();
  const postPauseResponse = await postPauseSave;
  expect(postPauseResponse.request().postDataJSON()).toMatchObject({ expectedVersion: 1 });
  expect(postPauseResponse.status()).toBe(409);
  await expect(result).toContainText(/version mismatch/i);
  const resumed = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === workflowUrl + "/resume");
  await result.getByRole("button", { name: "Resume", exact: true }).click();
  expect((await resumed).ok()).toBe(true);
  await expect(result.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  await expect(result).toHaveAttribute("data-workflow-version", "1");
  await editor.close();
});

test("D3/D6: desktop graph editing and approved Notion brief", async ({ page }) => {
  await verifyMeetingBrief(page, false);
});

test("D3/D6: mobile chat edits, reload, run and approval at 390x844", async ({ page }) => {
  await verifyMeetingBrief(page, true);
});

/** Use the same chat, approval and persisted result checks at both viewport sizes. */
async function verifyMeetingBrief(page: Page, mobile: boolean) {
  await page.setViewportSize({ width: 1280, height: 820 });
  await signIn(page);
  await createBot(page, mobile ? "Mobile workflow studio" : "Workflow studio");

  await connectMeetingApps(page);

  if (mobile) await page.setViewportSize({ width: 390, height: 844 });

  // Create the exact example graph from chat without manual seeding (explicit search criteria supplied).
  await send(page, 'Every weekday at 9 AM Asia/Kolkata, get today\'s Calendar meetings, find "meeting notes" files in Drive, summarize them, and ask me before posting to Slack.');
  const firstCard = page.getByTestId("workflow-card").first();
  await expect(firstCard).toBeVisible();
  await expect(firstCard).toHaveAttribute("data-workflow-version", "1");
  await expect(firstCard.getByRole("button", { name: /Calendar events/ })).toBeVisible();
  await expect(firstCard.getByRole("button", { name: /Drive search/ })).toBeVisible();
  await expect(firstCard.getByRole("button", { name: /Summary/ })).toBeVisible();
  await expect(firstCard.getByRole("button", { name: /Slack post/ })).toBeVisible();
  await expect(firstCard.getByText(/Missing app connection/)).toContainText("slack");

  const reviewDir = process.env.LOOMY_SCREENSHOT_DIR ?? join(process.cwd(), "test-results", "workflow-review");
  await mkdir(reviewDir, { recursive: true });
  if (mobile) {
    await expect(firstCard.getByRole("list", { name: "Workflow steps" })).toBeVisible();
  } else {
    // Verify zoom, incompatible-edge rejection, and type-compatible cycle rejection separately.
    await firstCard.getByRole("button", { name: "Zoom in workflow" }).click();
    await expect(firstCard.getByText("110%")).toBeVisible();
    await firstCard.getByRole("button", { name: /Slack post/ }).click();
    // A trigger has no input ports. Calendar accepts mapped inputs from preceding actions.
    await firstCard.getByLabel("Connect to node").selectOption("trigger");
    await firstCard.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(firstCard.getByRole("alert")).toContainText(/No compatible free input port/i);

    await firstCard.getByLabel("Connect to node").selectOption("calendar");
    await firstCard.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(firstCard.getByRole("alert")).toContainText(/cycle/i);

    // Type-compatible back-edge Slack post -> Summary must fail specifically with a cycle error.
    await firstCard.getByLabel("Connect to node").selectOption("summary");
    await firstCard.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(firstCard.getByRole("alert")).toContainText(/cycle/i);
    await expect(firstCard.getByRole("alert")).not.toContainText(/compatible/i);

    await firstCard.screenshot({ path: join(reviewDir, "workflow-desktop-v1.png"), animations: "disabled" });
  }

  // Follow-up edits via chat: move to 10 AM, then replace Slack with Notion page.
  await send(page, "move this to 10 AM");
  await expect(page.getByTestId("workflow-card").last()).toHaveAttribute("data-workflow-version", "2");
  await expect(page.getByTestId("workflow-card").last()).toContainText("0 10 * * 1-5");

  await send(page, "replace Slack with a Notion page demo-page-9");
  const latestCard = page.getByTestId("workflow-card").last();
  await expect(latestCard).toHaveAttribute("data-workflow-version", "3");
  await expect(latestCard).toContainText("Notion page append");

  // Reload and confirm v3 persists, then check narrow mobile ordered list view.
  await page.reload();
  const reloadedCard = page.getByTestId("workflow-card").last();
  await expect(reloadedCard).toHaveAttribute("data-workflow-version", "3");
  if (mobile) {
    await expect(reloadedCard.getByRole("list", { name: "Workflow steps" })).toBeVisible();
    await reloadedCard.screenshot({ path: join(reviewDir, "workflow-mobile-v3.png"), animations: "disabled" });
  }

  const runRequestPromise = page.waitForRequest((req) => req.method() === "POST" && /\/workflows\/[^/]+\/run$/.test(req.url()));
  await reloadedCard.getByRole("button", { name: "Run", exact: true }).click();
  const runRequest = await runRequestPromise;
  expect(JSON.parse(runRequest.postData() ?? "{}")).toEqual({ version: 3 });
  const approval = page.getByRole("region", { name: "Approval required" });
  await expect(approval).toBeVisible();
  await expect(approval).toContainText("demo-page-9");
  await expect(approval).toContainText("Product roadmap sync");
  await expect(approval).toContainText("meeting notes");
  await approval.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Workflow completed.")).toBeVisible();
  // Read the persisted approval and synthetic adapter receipt independently of the chat transcript.
  const workflow = new URL(runRequest.url());
  const saved = await page.request.get(`http://127.0.0.1:3001${workflow.pathname.replace(/\/run$/, "")}?version=3`, {
    headers: { Authorization: "Bearer fixture-alice" },
  });
  expect(saved.ok()).toBe(true);
  const { latestRun } = await saved.json() as WorkflowSnapshot;
  expect(latestRun).toMatchObject({ version: 3, status: "completed" });
  const gate = latestRun?.steps.find(step => step.nodeId === "approval");
  const output = latestRun?.steps.find(step => step.nodeId === "output");
  expect(gate?.input).toMatchObject({ pageId: "demo-page-9", text: expect.stringContaining("Product roadmap sync") });
  expect(gate?.input).toMatchObject({ text: expect.stringContaining("meeting notes") });
  expect(output).toMatchObject({
    status: "completed",
    attempt: 1,
    input: gate?.input,
    output: { pageId: "demo-page-9", appended: 1, demo: true },
  });
  await page.screenshot({ path: join(reviewDir, mobile ? "workflow-mobile-completed.png" : "workflow-completed.png"), animations: "disabled" });

  // Replay a stale result in history while keeping the displayed v3 graph intact.
  const result = page.getByTestId("workflow-card").last();
  await expect(result.getByRole("button", { name: /Calendar events/ })).toContainText("done");
  await page.route("**/bots/*/history*", async route => {
    const response = await route.fetch();
    const history = await response.json() as { runs: { events: RunEvent[] }[] };
    for (const run of history.runs) {
      for (const event of run.events) {
        if (event.type === "workflow" && event.workflow.latestRun?.version === 3) {
          event.workflow.latestRun.version = 2;
        }
      }
    }
    await route.fulfill({ response, json: history });
  });
  await page.reload();
  await expect(result).toContainText("last run v2");
  await expect(result).toHaveAttribute("data-workflow-version", "3");
  await expect(result.getByRole("button", { name: /Calendar events/ })).not.toContainText("done");
  await expect(result.getByText("done", { exact: true })).toHaveCount(0);
}

test("F09: Google Photos Picker handoff, cancel, expiry retry, and selection return on desktop and mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await signIn(page);
  await createBot(page, "Photos bot");
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Connect apps" });
  await panel.getByRole("searchbox", { name: "Search apps" }).fill("Google Photos");
  const card = panel.locator('[data-app-id="google-photos"]');
  const connectBtn = card.getByRole("button", { name: "Connect Google Photos" });
  if (await connectBtn.count()) {
    await connectBtn.click();
  }
  await expect(card.getByText("Google Photos · connected", { exact: true })).toBeVisible();

  // Start picker -> verify safe HTTPS handoff link -> cancel.
  await card.getByRole("button", { name: "Select photos" }).click();
  const picker = card.getByTestId("photos-picker-status");
  await expect(picker).toHaveAttribute("data-status", "pending");
  const handoff = picker.getByRole("link", { name: "Open Google Photos Picker" });
  await expect(handoff).toHaveAttribute("href", /^https:\/\//);
  await expect(handoff).toHaveAttribute("target", "_blank");
  await expect(handoff).toHaveAttribute("rel", /noopener/);
  await picker.getByRole("button", { name: "Cancel selection" }).click();
  await expect(picker).toHaveAttribute("data-status", "cancelled");
  await expect(picker.getByText("Selection cancelled.")).toBeVisible();

  // Mobile viewport: restart -> expire -> retry -> complete selection -> verify returned item.
  await page.setViewportSize({ width: 390, height: 844 });
  await picker.getByRole("button", { name: "Select photos" }).click();
  await expect(picker).toHaveAttribute("data-status", "pending");
  await picker.getByRole("button", { name: "Expire demo session" }).click();
  await expect(picker).toHaveAttribute("data-status", "expired");
  await expect(picker.getByText("Picker session expired.")).toBeVisible();

  await picker.getByRole("button", { name: "Try again" }).click();
  await expect(picker).toHaveAttribute("data-status", "pending");
  await picker.getByRole("button", { name: "Complete demo selection" }).click();
  await expect(picker).toHaveAttribute("data-status", "ready");
  await expect(picker.getByText("sample.jpg")).toBeVisible();
  await expect(picker.getByText("PHOTO", { exact: true })).toBeVisible();
});

test("F09: Google Photos Picker automatically completes after transient failure and hung poll, and stops on expiry and cancel", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await signIn(page);
  await createBot(page, "Photos polling bot");
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Connect apps" });
  await panel.getByRole("searchbox", { name: "Search apps" }).fill("Google Photos");
  const card = panel.locator('[data-app-id="google-photos"]');
  const connectBtn = card.getByRole("button", { name: "Connect Google Photos" });
  if (await connectBtn.count()) {
    await connectBtn.click();
  }
  await expect(card.getByText("Google Photos · connected", { exact: true })).toBeVisible();

  // Case 1: delayed automatic completion after one pending poll, one transient 503, and one hung request.
  let activeSession = "sess-auto-1";
  let createCount = 0;
  let expDeadline = "";
  const pollHits: string[] = [];
  await page.route("**/api/loomy/connections/*/photos/sessions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    createCount += 1;
    const id = createCount === 1 ? "sess-auto-1" : createCount === 2 ? "sess-exp-1" : createCount === 3 ? "sess-cancel-1" : "sess-unmount-1";
    activeSession = id;
    const expiresAt = id === "sess-exp-1"
      ? (expDeadline = new Date(Date.now() + 900).toISOString())
      : new Date(Date.now() + 60_000).toISOString();
    return route.fulfill({
      status: 201,
      json: {
        sessionId: id,
        pickerUri: `https://photospicker.google.com/${id}`,
        expiresAt,
        status: "pending",
        pollIntervalMs: 120,
      },
    });
  });
  await page.route("**/api/loomy/connections/*/photos/sessions/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/cancel")) {
      return route.fulfill({
        status: 200,
        json: { sessionId: activeSession, pickerUri: `https://photospicker.google.com/${activeSession}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), status: "cancelled" },
      });
    }
    const id = url.pathname.split("/").at(-1)!;
    pollHits.push(id);
    if (id === "sess-auto-1") {
      if (pollHits.length === 1) {
        return route.fulfill({
          status: 200,
          json: { sessionId: id, pickerUri: `https://photospicker.google.com/${id}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), status: "pending", pollIntervalMs: 120 },
        });
      }
      if (pollHits.length === 2) {
        return route.fulfill({ status: 503, json: { error: "Temporary picker outage" } });
      }
      if (pollHits.length === 3) {
        // Hold open beyond pollTimeoutMs so client aborts the hung poll and retries the same session.
        await page.waitForTimeout(12_000).catch(() => {});
        return route.abort().catch(() => {});
      }
      return route.fulfill({
        status: 200,
        json: {
          sessionId: id,
          pickerUri: `https://photospicker.google.com/${id}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          status: "ready",
          items: [{ id: "auto-1", type: "PHOTO", filename: "delayed.jpg" }],
        },
      });
    }
    return route.fulfill({
      status: 200,
      json: {
        sessionId: id,
        pickerUri: `https://photospicker.google.com/${id}`,
        expiresAt: id === "sess-exp-1" ? expDeadline : new Date(Date.now() + 60_000).toISOString(),
        status: "pending",
        pollIntervalMs: 120,
      },
    });
  });

  await card.getByRole("button", { name: "Select photos" }).click();
  const picker = card.getByTestId("photos-picker-status");
  await expect(picker).toHaveAttribute("data-status", "pending");
  await expect(card.getByText("Temporary picker outage")).toBeVisible({ timeout: 5_000 });
  await expect(picker).toHaveAttribute("data-status", "ready", { timeout: 15_000 });
  await expect(picker.getByText("delayed.jpg")).toBeVisible();
  expect(createCount).toBe(1);
  expect(pollHits.filter((id) => id === "sess-auto-1").length).toBe(4);

  // Case 2: expiry stops polling without additional requests.
  await picker.getByRole("button", { name: "Select more" }).click();
  await expect(picker).toHaveAttribute("data-status", "expired", { timeout: 5_000 });
  const pollsAtExpiry = pollHits.filter((id) => id === "sess-exp-1").length;
  await page.waitForTimeout(500);
  expect(pollHits.filter((id) => id === "sess-exp-1").length).toBe(pollsAtExpiry);

  // Case 3: cancel stops polling without additional requests.
  await picker.getByRole("button", { name: "Try again" }).click();
  await expect(picker).toHaveAttribute("data-status", "pending");
  await picker.getByRole("button", { name: "Cancel selection" }).click();
  await expect(picker).toHaveAttribute("data-status", "cancelled");
  const pollsAtCancel = pollHits.filter((id) => id === "sess-cancel-1").length;
  await page.waitForTimeout(500);
  expect(pollHits.filter((id) => id === "sess-cancel-1").length).toBe(pollsAtCancel);

  // Case 4: unmounting the picker (closing Connections dialog) stops polling cleanly.
  await picker.getByRole("button", { name: "Select photos" }).click();
  await expect(picker).toHaveAttribute("data-status", "pending");
  await panel.getByRole("button", { name: "Close connections" }).click();
  await expect(panel).toBeHidden();
  const pollsAtUnmount = pollHits.filter((id) => id === "sess-unmount-1").length;
  await page.waitForTimeout(500);
  expect(pollHits.filter((id) => id === "sess-unmount-1").length).toBe(pollsAtUnmount);
});

test("app actions expose read, create and edit with a dedicated approval for each mutation", async ({ page }) => {
  await signIn(page);
  await createBot(page, "App operations");
  await connectMeetingApps(page);
  await send(page, 'Every Friday at 9 AM UTC, summarize Calendar meetings and "notes" files in Drive for Notion page first-page-1.');
  const card = page.getByTestId("workflow-card").first();
  const add = card.getByLabel("Add app action");
  await expect(add.locator("optgroup")).toHaveCount(15);
  await add.selectOption("drive.create");
  await card.getByLabel("Name", { exact: true }).fill("Plan");
  await add.selectOption("drive.update");
  await card.getByLabel("File Id", { exact: true }).fill("file_123");
  await card.getByLabel("Name", { exact: true }).fill("Revised plan");
  await add.selectOption("drive.search");
  await card.getByLabel("Drive query").fill("Plan");
  const request = page.waitForRequest(req => req.method() === "PATCH" && req.url().includes("/workflows/"));
  await card.getByRole("button", { name: "Save", exact: true }).click();
  const { nodes, edges } = (await request).postDataJSON();
  const gates = new Set<string>();
  for (const capability of ["drive.create", "drive.update"]) {
    const target = nodes.find((n: { capability?: string }) => n.capability === capability);
    const link = edges.find((e: { to: string }) => e.to === target.id);
    expect(nodes).toContainEqual(expect.objectContaining({ id: link.from, kind: "approval" }));
    gates.add(link.from);
  }
  expect(gates.size).toBe(2);
  await expect(card).toHaveAttribute("data-workflow-version", "2");
});

test("delete confirmations protect chat and workflow separately on desktop and mobile", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Keep this bot");
  await createBot(page, "Disposable workspace");
  const botUrl = page.url();
  await connectApps(page, ["GitHub", "Google Docs"]);
  await send(page, "Build a workflow to make a Google Doc for upcoming GitHub issues.");
  const cards = page.getByTestId("workflow-card");
  await expect(cards).toHaveCount(1);
  await send(page, "https://github.com/acme/test");
  await expect(cards).toHaveCount(2);
  await cards.last().getByRole("button", { name: "Activate" }).click();
  await expect(cards.last().getByRole("status")).toContainText("Workflow active");
  const workflowDialog = page.getByRole("dialog", { name: "Delete workflow?" });
  await cards.first().getByRole("button", { name: "Delete workflow" }).click();
  await expect(workflowDialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await workflowDialog.getByRole("button", { name: "Delete workflow" }).click();
  await expect(workflowDialog.getByRole("alert")).toContainText("latest version");
  await page.keyboard.press("Escape");
  await expect(cards).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  const trash = cards.last().getByRole("button", { name: "Delete workflow" });
  await trash.click();
  await expect(workflowDialog).toContainText("New GitHub issue");
  await capture(workflowDialog, "remove-workflow.png");
  await workflowDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(cards).toHaveCount(2);
  await trash.click();
  await workflowDialog.getByRole("button", { name: "Delete workflow" }).click();
  await expect(cards).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("assistant-reply").last()).toContainText("acme/test");
  await expect(cards).toHaveCount(0);
  await page.getByRole("button", { name: "Schedules for Disposable workspace" }).click();
  await expect(page.getByText("No schedules", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close schedules" }).click();

  await page.getByRole("button", { name: "Open navigation" }).click();
  const removeBot = page.getByRole("button", { name: "Delete bot Disposable workspace" });
  await removeBot.click();
  const botDialog = page.getByRole("dialog", { name: "Delete bot and chat?" });
  await expect(botDialog).toContainText("Disposable workspace");
  await capture(botDialog, "remove-bot.png");
  await botDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(removeBot).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.getByRole("link", { name: /Disposable workspace/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete bot" }).click();
  await botDialog.getByRole("button", { name: "Delete bot" }).click();
  await expect(page).toHaveURL(/\/bots$/);
  await expect(removeBot).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Keep this bot/ })).toBeVisible();
  await page.goto(botUrl);
  await expect(page.getByRole("heading", { name: "Bot not found" })).toBeVisible();
});

test("chat adds sources and changes timing on the same draft across screen sizes and reloads", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Source edits");
  await send(page, "Monitor Gmail and Calendar every two hours");
  const cards = page.getByTestId("workflow-card");
  const current = cards.last();
  const steps = current.getByRole("list", { name: "Workflow steps" }).getByRole("listitem");
  await expect(current).toHaveAttribute("data-workflow-version", "1");
  await expect(current.getByRole("button", { name: /Gmail .*Read inbox action/ })).toBeVisible();
  await expect(current.getByRole("button", { name: /Google Calendar .*List events action/ })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(steps).toHaveCount(4);
  await send(page, "Also include Google Tasks in this digest");
  await expect(current).toHaveAttribute("data-workflow-version", "2");
  await expect(current).toContainText("0 */2 * * *");
  await expect(steps).toHaveCount(5);
  await expect(page.getByTestId("assistant-reply").last()).toContainText("Updated your workflow draft to v2 for 3 apps");
  await send(page, "Change this to every 30 minutes");
  await expect(current).toHaveAttribute("data-workflow-version", "3");
  await page.reload();
  await expect(current).toHaveAttribute("data-workflow-version", "3");
  await expect(current).toContainText("*/30 * * * *");
  await expect(steps).toHaveCount(5);
  await expect(current.getByText(/Missing app connection/)).toContainText("google-tasks");
  await expect(current.getByRole("button", { name: "Activate" })).toBeDisabled();
  await expect(current.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  expect(await current.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 820 });
  await connectApps(page, ["Gmail", "Google Calendar", "Google Tasks"]);
  await expect(current.getByRole("button", { name: "Activate" })).toBeEnabled();
  await expect(current.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
});

test("chat builds, edits and runs an unattended digest across the entire app catalog", async ({ page }) => {
  test.setTimeout(100_000);
  await signIn(page);
  await createBot(page, "Round the clock");
  await send(page, "Make an autonomous agent that checks every app around the clock, even when I am offline.");
  const cards = page.getByTestId("workflow-card");
  await expect(cards).toHaveCount(1);
  const card = cards.last();
  await expect(card).toContainText("0 * * * *");
  await expect(card.getByRole("list", { name: "Workflow steps" }).getByRole("listitem")).toHaveCount(REAL_APPS.length + 2);
  await expect(card.getByRole("button", { name: "Activate" })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  await expect(page.getByTestId("assistant-reply").last()).toContainText("Saved a workflow draft for " + REAL_APPS.length + " apps");
  await send(page, "Change this to every 20 minutes in Asia/Kolkata");
  await expect(cards).toHaveCount(2);
  await expect(card).toContainText("*/20 * * * *");
  await expect(card).toHaveAttribute("data-workflow-version", "2");
  await page.reload();
  await expect(card).toHaveAttribute("data-workflow-version", "2");
  await expect(card.getByText(/Missing app connection/)).toContainText("google-sheets");
  await card.getByText(/Set up app inputs/).click();
  const sheet = card.getByLabel("Google Sheets · Spreadsheet ID", { exact: true });
  await sheet.fill("sheet_123");
  await connectApps(page, REAL_APPS.map(app => app.displayName));
  await expect(card.getByText(/Missing app connection/)).toHaveCount(0);
  await expect(sheet).toHaveValue("sheet_123");
  await page.setViewportSize({width: 390, height: 844});
  const values = {
    "Google Drive · Drive query": "budget",
    "Google Docs · Document ID": "doc_123",
    "Google Sheets · Range": "Sheet1!A1:B2",
    "Google Slides · Presentation ID": "deck_123",
    "Google Meet · Meeting space ID": "abc-defg-hij",
    "Google Contacts · Query": "Demo",
    "Google Forms · Form ID": "form_123",
    "Slack · Slack channel": "C012345",
    "Slack · Thread timestamp": "12345.123456",
    "Notion · Query": "notes",
  };
  for (const [label, value] of Object.entries(values)) await card.getByLabel(label, { exact: true }).fill(value);
  await expect(card).toContainText("Ready to save");
  expect(await card.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await captureWorkflow(card, "all-apps-setup.png");
  const updated = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("/workflows/"));
  await card.getByRole("button", { name: "Save inputs" }).click();
  const saved = await (await updated).json() as WorkflowSnapshot;
  expect(saved.missingInputs).toEqual([]);
  expect(saved.missingConnections).toEqual([]);
  expect(saved.version.nodes.filter(n => n.kind === "action").map(n => n.app).sort()).toEqual(REAL_APPS.map(a => a.id).sort());
  expect(saved.version.nodes.find(n => n.app === "google-photos")?.capability).toBe("photos.albums.list");
  expect(saved.version.nodes.some(n => n.kind === "approval")).toBe(false);
  await expect(card).toHaveAttribute("data-workflow-version", "3");
  await card.getByRole("button", { name: "Activate" }).click();
  await expect(card.getByRole("status")).toContainText("Workflow active");
  await card.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(card.getByRole("status")).toContainText("Workflow paused");
  await page.setViewportSize({width: 1280, height: 900});
  await card.getByRole("button", { name: "Run", exact: true }).click();
  await expect(cards).toHaveCount(3);
  const digest = card.locator("details").filter({ hasText: "Latest summary" });
  for (const sample of ["Welcome to the demo inbox", "Demo row", "Demo project album", "Sample Slack thread message.", "Meeting notes"]) {
    await expect(digest).toContainText(sample);
  }
  await expect(card.getByRole("listitem").filter({ hasText: "done" })).toHaveCount(REAL_APPS.length + 2);
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await captureWorkflow(card, "all-apps-result.png");
  await page.reload();
  await expect(card).toContainText("Demo project album");
});

test("a specific Photos selection can be attached to a manual draft without copying session IDs", async ({ page }) => {
  await signIn(page);
  await createBot(page, "Photo selection");
  await connectApps(page, ["Google Photos"]);
  await send(page, "Create a manual workflow for photos.get_selection in Google Photos.");
  const card = page.getByTestId("workflow-card").first();
  await card.getByRole("button", { name: /Get selected photos/ }).click();
  await card.getByRole("button", { name: "Choose photos" }).click();
  await card.getByRole("button", { name: "Select photos" }).click();
  await card.getByRole("button", { name: "Complete demo selection" }).click();
  await card.getByRole("button", { name: "Use selection" }).click();
  await expect(card.getByLabel("Photos Picker session ID")).not.toHaveValue("");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card).toHaveAttribute("data-workflow-version", "2");
  await expect(card.getByRole("button", { name: "Activate" })).toHaveCount(0);
  await card.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByTestId("assistant-reply").last()).toContainText("Workflow completed");
});

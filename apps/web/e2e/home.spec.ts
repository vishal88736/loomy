/** The public tour is usable before login and never starts a real bot run. */
import { expect, test } from "@playwright/test";

test("home stays public and Get started opens chat after sign-in", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName("Your own little team of bots.");
  await expect(page.getByText("Open source, fast alternative to Grok bot.", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "GitHub", exact: true })).toHaveAttribute("href", "https://github.com/vishal88736/loomy");
  await expect(page.locator('input[type="password"], input[type="email"]')).toHaveCount(0);
  await expect(page.getByRole("form", { name: "Answer question" })).toBeVisible();
  await page.getByRole("link", { name: "Get started" }).first().click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByRole("link", { name: "Back home" }).click();
  await page.getByRole("link", { name: "Get started" }).last().click();
  await expect(page.getByRole("button", { name: "Continue as Alice" })).toBeVisible();
  await page.getByRole("button", { name: "Continue as Alice" }).click();
  await expect(page.getByRole("navigation", { name: "Bots" })).toBeVisible();
  await expect(page).toHaveURL("/bots");
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("team of bots");
  await page.getByRole("link", { name: "Get started" }).first().click();
  await expect(page).toHaveURL("/bots");
  await expect(page.getByRole("navigation", { name: "Bots" })).toBeVisible();
});

test("signed-out chat visits require sign-in and Google errors stay on the sign-in page", async ({ page }) => {
  await page.goto("/bots");
  await expect(page).toHaveURL("/sign-in");
  await expect(page.getByRole("button", { name: "Continue as Alice" })).toBeVisible();
  await page.goto("/sign-in?error=google");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Sign-in did not finish.");
  await page.getByRole("link", { name: "Back home" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("team of bots");
});

test("Meadow follows the pointer, reveals tiles once and respects a change to reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 640 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const eyes = page.locator(".field-bot .bot-eyes");
  await expect(eyes).toHaveCount(3);
  await expect(page.locator(".hand-line svg")).toHaveCSS("animation-name", "meadow-pencil");
  await expect(page.locator(".home-plane .paper-plane")).toHaveCSS("animation-name", "meadow-flight");
  const gaze = () => eyes.evaluateAll(nodes => nodes.map(node => Math.sign(parseFloat(getComputedStyle(node).translate))));
  await expect(async () => {
    await page.mouse.move(50, 300);
    expect(await gaze()).toEqual([-1, -1, -1]);
  }).toPass({ timeout: 5000 });
  await page.mouse.move(1150, 300);
  await expect.poll(gaze).toEqual([1, 1, 1]);

  const tile = page.locator(".bento > *").first();
  const revealTile = () => tile.evaluate(node => window.scrollBy(0, node.getBoundingClientRect().top - innerHeight + 70));
  await revealTile();
  await expect(tile).toHaveAttribute("data-arrived", "");
  await expect(tile).toHaveCSS("animation-name", "meadow-rise");
  await expect(tile.locator(".doodle").first()).toHaveCSS("animation-name", "meadow-pop");
  await tile.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(tile).not.toBeInViewport();
  await revealTile();
  await expect(tile).toBeInViewport();
  expect(await tile.evaluate(node => node.getAnimations().length)).toBe(0);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.move(220, 250);
  await expect(eyes.first()).toHaveCSS("translate", "none");
  await expect(eyes.first()).toHaveCSS("animation-name", "none");
  await expect(tile).not.toHaveAttribute("data-arrived");
  await expect(page.locator(".hand-line svg")).toHaveCSS("animation-name", "none");
  await expect(page.locator(".home-plane .paper-plane")).toHaveCSS("animation-name", "none");
});

test("the Meadow hero fills the first phone screen and keeps the artwork clear of the actions", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  for (const [width, height] of [[320, 568], [375, 667], [390, 844], [430, 932], [460, 1000]]) {
    await page.setViewportSize({ width, height });
    const layout = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      return {
        hero: Math.round(rect(".meadow-sky").height),
        skyGap: rect("h1").top - Math.max(rect(".home-plane").bottom, rect(".home-sun").bottom),
        fieldGap: rect(".field-bot.marigold").top - rect(".home-actions").bottom,
        bottom: rect(".panorama").bottom,
      };
    });
    expect(layout.hero).toBe(height);
    expect(layout.skyGap).toBeGreaterThan(0);
    expect(layout.fieldGap).toBeGreaterThan(0);
    expect(layout.bottom).toBeLessThanOrEqual(height);
  }
});

test("Meadow has working examples and mobile navigation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const sky = page.getByRole("button", { name: "Toggle night sky" });
  await sky.click();
  await expect(sky).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("link", { name: "GitHub", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Meet the bots" }).click();
  await page.getByRole("link", { name: "Try the Research bot" }).click();
  await page.getByRole("button", { name: "Show the details" }).click();
  await expect(page.getByText(/Clay and firing/)).toBeVisible();
  await page.getByRole("button", { name: /Sort my inbox/ }).click();
  await page.getByRole("button", { name: "Draft a reply" }).click();
  await expect(page.getByRole("paragraph").filter({ hasText: /all six of us/ })).toBeVisible();
  await page.getByRole("button", { name: /Plan a trip/ }).click();
  await page.getByRole("button", { name: "Plan Sunday" }).click();
  await expect(page.getByText(/Kukkarahalli Lake/)).toBeVisible();
  await page.getByText("Do I have to keep Loomy open?").click();
  await expect(page.getByText(/You can close the tab/)).toBeVisible();
});

test("Meadow fits phones, tablets and desktop", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 375, 414, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 840 });
    await expect(page.locator("h1")).toBeVisible();
    expect(await page.evaluate(() => {
      const overflow = Array.from(document.querySelectorAll("a, button, summary, h1, h2")).filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.width && (rect.left < -1 || rect.right > innerWidth + 1);
      });
      const clipped = Array.from(document.querySelectorAll(".bento strong, .bento strong + span"))
        .filter(el => el.scrollWidth > el.clientWidth + 1);
      return { width: document.documentElement.scrollWidth, overflow: [...overflow, ...clipped].map(el => el.getAttribute("aria-label") ?? el.textContent) };
    })).toEqual({ width, overflow: [] });
  }
  await page.getByRole("link", { name: "Get started" }).first().click();
  await expect(page).toHaveURL(/\/sign-in$/);
});

test("demo conversations keep their answers, approvals and schedules locally", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/api/loomy/") || request.method() === "POST") calls.push(request.url());
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("link", { name: "Try the demo" }).click();
  const demo = page.getByRole("region", { name: "Interactive Loomy demo" });
  const button = (name: string) => demo.getByRole("button", { name, exact: true });
  await button("Gmail replies").click();
  await button("Google Calendar").click();
  await button("Submit answer").click();
  await button("Make it a morning checklist").click();
  const meeting = demo.getByRole("checkbox", { name: /portfolio review/ });
  await meeting.check();
  const routine = demo.getByRole("switch", { name: "Morning brief" });
  await routine.click();
  await expect(demo.getByText("Paused")).toBeVisible();
  await button("Inbox details").click();
  await expect(routine).toBeHidden();
  await button("Writing buddy").click();
  await button("Approve").click();
  await expect(demo.getByRole("paragraph").filter({ hasText: /Draft saved for review/ })).toBeVisible();
  await button("Inbox").click();
  await expect(meeting).toBeChecked();
  await expect(routine).not.toBeChecked();
  await button("See bot’s screen").click();
  await expect(demo.getByRole("dialog", { name: "Inbox’s screen" })).toBeVisible();
  await button("Take control").click();
  await button("Seat C3").click();
  await expect(button("Hand back")).toBeDisabled();
  await button("Seat C5").click();
  await button("Close browser").click();
  await expect(meeting).toBeChecked();
  await button("See bot’s screen").click();
  await expect(button("Seat C5")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(button("See bot’s screen")).toBeFocused();
  await button("Reset").click();
  await button("See bot’s screen").click();
  await expect(button("Seat C5")).toBeDisabled();
  await expect(button("Seat C5")).toHaveAttribute("aria-pressed", "false");
  await button("Close browser").click();
  await expect(routine).toBeChecked();
  await button("Writing buddy").click();
  await button("Deny").click();
  await expect(demo.getByRole("paragraph").filter({ hasText: /No draft saved/ })).toBeVisible();
  expect(calls).toEqual([]);
});

test("mobile visitors can switch bots, hand a browser back and borrow prompts", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#demo");
  const demo = page.getByRole("region", { name: "Interactive Loomy demo" });
  await demo.getByRole("button", { name: "Choose a bot" }).click();
  await demo.getByRole("button", { name: "Study partner", exact: true }).click();
  await demo.getByRole("button", { name: "La cuenta, por favor" }).click();
  await expect(demo.getByRole("paragraph").filter({ hasText: /Exactly!/ })).toBeVisible();
  await demo.getByRole("button", { name: "Study partner details" }).click();
  await demo.getByRole("switch").click();
  await demo.getByRole("button", { name: "See bot’s screen" }).click();
  const screen = demo.getByRole("dialog", { name: "Study partner’s screen" });
  const scrollBefore = await page.evaluate(() => scrollY);
  const seat = screen.getByRole("button", { name: "Seat B1" });
  await expect(seat).toBeDisabled();
  await screen.getByRole("button", { name: "Take control" }).click();
  await expect(page).toHaveURL(/#demo$/);
  expect(await page.evaluate(() => scrollY)).toBe(scrollBefore);
  await expect(screen.getByRole("button", { name: "Seat B3" })).toBeDisabled();
  await seat.click();
  await screen.getByRole("button", { name: "Seat B2" }).click();
  await screen.getByRole("button", { name: "Hand back" }).click();
  await expect(screen.getByText(/B1 and B2/)).toBeVisible();
  await expect(seat).toBeDisabled();
  await screen.getByRole("button", { name: "Replay" }).click();
  await expect(screen.getByText("C3 + C4")).toBeVisible();
  await screen.getByRole("button", { name: "Close bot screen" }).click();
  await expect(demo.getByRole("switch")).not.toBeChecked();
  for (const category of ["Learning", "Home", "Work", "Weekends"]) {
    await page.getByRole("button", { name: category, exact: true }).click();
    await expect(page.getByRole("button", { name: /Copy prompt for/ })).toHaveCount(3);
  }
  await page.getByRole("button", { name: /Copy prompt for Watch for cancellations/ }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("Saturday wheel class");
});

test("the illustrated bento leads to eight local app workflows", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/#features");
  const features = page.getByRole("region", { name: "Loomy features" });
  await expect(features.locator("a, button")).toHaveCount(6);
  await features.getByRole("button", { name: /On a schedule/ }).click();
  await expect(features.getByText("6 pm", { exact: true })).toBeVisible();
  await features.getByRole("button", { name: /Memory/ }).click();
  await expect(features.getByText("By rail, then!")).toBeVisible();
  await features.getByRole("button", { name: /Voice dictation/ }).click();
  await expect(features.getByText("Check Friday fares.")).toBeVisible();
  await features.getByRole("link", { name: /Web search and browsing/ }).click();
  await expect(page).toHaveURL(/#demo$/);
  await expect(page.getByRole("button", { name: "Browser", exact: true })).toHaveCount(0);
  await features.getByRole("link", { name: /Long-running tasks/ }).click();
  await expect(page.getByRole("form", { name: "Answer question" })).toBeVisible();
  await features.getByRole("link", { name: /Connected apps/ }).click();
  await expect(page).toHaveURL(/#apps$/);
  const apps = page.getByRole("region", { name: "App examples" });
  const picker = apps.getByRole("group", { name: "Pick an app" });
  const names = ["Slack", "Linear", "Google Calendar", "Notion", "Google Drive", "Google Sheets", "Gmail", "Figma"];
  const requests: string[] = [];
  page.on("request", request => {
    if (request.method() !== "GET" || new URL(request.url()).pathname.startsWith("/api/")) requests.push(request.url());
  });
  for (const name of names) {
    const app = picker.getByRole("button", { name, exact: true });
    await app.click();
    await expect(app).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => app.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    const example = apps.locator('[aria-live="polite"]');
    await expect(example).toContainText(name);
    await example.getByRole("button").click();
    await example.getByRole("button", { name: "Replay example" }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  }
  expect(requests).toEqual([]);
});

/**
 * Proves the floating Screens button sits on top of nothing a person reads or
 * taps: on every page that shows it, at phone, tablet and desktop widths, its
 * box must not cross a link, a button, a field or the words of a heading. The
 * page that started this is `/me`, where the button covered End session on a
 * phone - a tap in the middle of End session opened the screen index instead.
 *
 * A link, button or field is measured by its box, since all of it is the
 * target. A heading is measured by its words, line by line: a heading is
 * usually a block as wide as its column, so its box runs on to the right edge
 * long after the words have stopped, and says nothing about what is covered.
 * A heading whose box reaches under the button while its words do not is
 * listed as a note, not a failure.
 *
 * The button is `position: fixed`, so the question is asked where a page is
 * first seen, at the top; scrolled, any page's content passes under it. Room
 * for it is the pair of utilities in `globals.css` (`below-screens-button`,
 * `beside-screens-button`); this is the check that they and the button still
 * agree, on the real layout with the real fonts, which no server-side test
 * can see.
 *
 * `/me` is checked with an ordinary name and with the two longest the sign-up
 * allows (24 characters), one of them a single word that can only fit by
 * breaking: End session must stay whole and on screen, the name shown in
 * full, and the page must not scroll sideways.
 *
 * It WRITES to the server's database, so point it at a development one: it
 * registers three drivers under those names (signing them in on a re-run)
 * and checks each in on a rig, then ends the session. It never takes a rig
 * over: a rig someone else is on fails the run instead. The staff pages need a
 * staff sign-in, and the round page needs a league round to exist; without a
 * round it says so and checks the rest.
 *
 * Runs against a live server in the system's Google Chrome through
 * `playwright-core`, like `leaderboards-phone-check.ts`. The browser is kept
 * to that server: a request to any other origin is refused.
 *
 * Usage (server already running, see README):
 *   npx tsx scripts/screens-button-check.ts [--url http://localhost:3000]
 *     [--viewports 360x640,390x844,768x1024,1024x768,1440x900]
 *     [--rig demo-rig-1]
 *     [--staff-email staff@oasis.test] [--staff-password oasis-staff-demo]
 *     [--shots <folder>]   full-page screenshot of every page at every width
 *     [--boxes <file>]     every measured box as JSON, to compare two builds
 *
 * Exits non-zero if any page fails, after checking all of them.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const origin = new URL(arg("url", "http://localhost:3000")).origin;
const viewports = arg("viewports", "360x640,390x844,768x1024,1024x768,1440x900")
  .split(",")
  .map((size) => {
    const [width, height] = size.split("x").map(Number);
    return { width, height };
  });
const rig = arg("rig", "demo-rig-1");
const staffEmail = arg("staff-email", "staff@oasis.test");
const staffPassword = arg("staff-password", "oasis-staff-demo");
const shots = arg("shots", "");
const boxesFile = arg("boxes", "");

/** Both are 24 characters, the most `displayNameSchema` takes. */
const LONG_NAME = "Bartholomew Featherstone";
const LONG_WORD = "Wolfeschlegelsteinhausen";
/** And an ordinary one: with it End session sits right under the button. */
const SHORT_NAME = "Jo Park";
/** The script's own drivers; a re-run signs back in with it. */
const PIN = "4826";

/** Link, button, field or heading. */
const CHECKED =
  'a[href], button, input, select, textarea, summary, [role="button"], [role="link"], h1, h2, h3, h4, h5, h6';

type Box = { x: number; y: number; width: number; height: number };
type Element = {
  name: string;
  box: Box;
  /** Something a person reads or taps is under the button. */
  crosses: boolean;
  /** The element's own box is, whether or not its words are. */
  boxCrosses: boolean;
  tapOpensMenu: boolean;
  clipped: boolean;
};
type Measured = { button: Box | null; main: Box | null; pageWidth: number; elements: Element[] };
type Visit = {
  label: string;
  path: string;
  /** The checked-in `/me`: End session and this name have rules of their own. */
  seated?: string;
};
type Result = Visit & { viewport: string; measured: Measured; problems: string[]; notes: string[] };

/**
 * Everything is measured in one pass inside the page. One anonymous function
 * with no named ones inside it: the `__name` helper tsx wraps named functions
 * in does not exist there.
 */
function measure(page: Page): Promise<Measured> {
  return page.evaluate((checked) => {
    const trigger = document.querySelector<HTMLElement>(
      '[data-screen-menu] button[aria-haspopup="dialog"]',
    );
    const shown = trigger !== null && trigger.checkVisibility({ checkVisibilityCSS: true });
    const b = shown ? trigger.getBoundingClientRect() : null;
    const main = document.querySelector("main")?.getBoundingClientRect() ?? null;
    const elements = [];
    for (const el of document.querySelectorAll<HTMLElement>(checked)) {
      if (el.closest("[data-screen-menu]")) continue;
      if (!el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) continue;
      const r = el.getBoundingClientRect();
      // A 1px box is a screen-reader-only label, not something on screen.
      if (r.width <= 1 || r.height <= 1) continue;

      // Cut-off text is wider than its own box, with or without an ellipsis.
      const range = document.createRange();
      range.selectNodeContents(el);
      const clipped = range.getBoundingClientRect().width > r.width + 1;

      let crosses = false;
      let boxCrosses = false;
      let tapOpensMenu = false;
      if (b && trigger) {
        // A heading is its words, one box per line; anything else is its box.
        const parts = /^H[1-6]$/.test(el.tagName) ? [...range.getClientRects()] : [r];
        for (const part of [r, ...parts]) {
          const across = Math.min(part.right, b.right) - Math.max(part.left, b.left);
          const down = Math.min(part.bottom, b.bottom) - Math.max(part.top, b.top);
          // Half a pixel of tolerance: two boxes that only touch do not cross.
          if (across <= 0.5 || down <= 0.5) continue;
          if (part === r) boxCrosses = true;
          if (parts.includes(part)) crosses = true;
        }
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        tapOpensMenu = hit !== null && trigger.contains(hit);
      }

      // textContent, not innerText: the name is the words as written, before
      // any `uppercase` the stylesheet puts on them.
      const text = (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
      const label = text || el.getAttribute("placeholder") || el.getAttribute("name") || el.id;
      elements.push({
        name: `${el.tagName.toLowerCase()} "${label.slice(0, 40)}"`,
        box: {
          x: Math.round(r.left * 100) / 100,
          y: Math.round((r.top + window.scrollY) * 100) / 100,
          width: Math.round(r.width * 100) / 100,
          height: Math.round(r.height * 100) / 100,
        },
        crosses,
        boxCrosses,
        tapOpensMenu,
        clipped,
      });
    }
    return {
      button: b ? { x: b.left, y: b.top, width: b.width, height: b.height } : null,
      main: main ? { x: main.left, y: main.top, width: main.width, height: main.height } : null,
      pageWidth: document.documentElement.scrollWidth,
      elements,
    };
  }, CHECKED);
}

function judge(visit: Visit, width: number, measured: Measured): string[] {
  const problems: string[] = [];
  // Where the button shows on `/tv` is that page's own rule, proven by
  // `tv:check`; everywhere else a missing button would pass this by default.
  if (!measured.button && visit.path !== "/tv") problems.push("the Screens button is not shown");
  for (const el of measured.elements) {
    if (!el.crosses) continue;
    problems.push(
      `${el.name} is under the Screens button` +
        (el.tapOpensMenu ? " (a tap at its middle opens the screen index)" : ""),
    );
  }
  if (visit.seated) {
    const end = measured.elements.find((el) => el.name === 'button "End session"');
    if (!end) problems.push("End session is not shown");
    else if (end.box.x < 0 || end.box.x + end.box.width > width) problems.push("End session runs off screen");
    else if (end.clipped) problems.push("End session is cut off");
    const name = measured.elements.find((el) => el.name === `h1 "${visit.seated}"`);
    if (!name) problems.push(`the name "${visit.seated}" is not shown`);
    else if (name.clipped) problems.push(`the name "${visit.seated}" is cut off`);
    else if (name.box.x < 0 || name.box.x + name.box.width > width) {
      problems.push(`the name "${visit.seated}" runs off screen`);
    }
    if (measured.pageWidth > width) {
      problems.push(`the page is ${measured.pageWidth}px wide, wider than the screen`);
    }
  }
  return problems;
}

const slug = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function check(page: Page, visits: Visit[], results: Result[]) {
  for (const visit of visits) {
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      await page.goto(origin + visit.path, { waitUntil: "load" });
      // Pages that poll never go fully quiet; a short quiet spell is enough
      // for the first paint's own requests, and the fonts decide the widths.
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const measured = await measure(page);
      const problems = judge(visit, viewport.width, measured);
      const size = `${viewport.width}x${viewport.height}`;
      const notes = measured.elements
        .filter((el) => el.boxCrosses && !el.crosses)
        .map((el) => `${el.name}: its box reaches under the Screens button, its words do not`);
      results.push({ ...visit, viewport: size, measured, problems, notes });
      if (shots) {
        await page.screenshot({ path: join(shots, `${slug(visit.label)}-${viewport.width}.png`), fullPage: true });
      }
      console.log(`${problems.length === 0 ? "ok  " : "FAIL"} ${size.padEnd(9)} ${visit.label}`);
      for (const problem of problems) console.log(`       ${problem}`);
      for (const note of notes) console.log(`       note: ${note}`);
    }
  }
}

/**
 * A POST from the page itself, as the app's own forms send it. The session
 * cookie is `Secure` in a production build, and it is the browser that knows
 * a loopback address may still have it; a request made outside the page is
 * not signed in.
 */
async function post(page: Page, path: string, data: unknown = {}) {
  if (!page.url().startsWith(origin)) await page.goto(`${origin}/staff/login`, { waitUntil: "load" });
  return page.evaluate(
    async (request) => {
      const res = await fetch(request.path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request.data),
      });
      const text = await res.text();
      let body: { status?: string; error?: string } = {};
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON: the status says enough.
      }
      return { ok: res.ok, status: res.status, body };
    },
    { path, data },
  );
}

async function signIn(page: Page, displayName: string) {
  let res = await post(page, "/api/auth/register", { displayName, pin: PIN });
  if (res.status === 409) res = await post(page, "/api/auth/login", { displayName, pin: PIN });
  if (!res.ok) {
    throw new Error(`could not sign in as "${displayName}": HTTP ${res.status} ${res.body.error ?? ""}`);
  }
  // Left on a rig by a run that was stopped half way.
  await post(page, "/api/session/end");
}

async function checkIn(page: Page) {
  const res = await post(page, "/api/checkin", { qrToken: rig });
  if (res.ok && res.body.status === "checked_in") return;
  if (res.body.status === "needs_confirmation") {
    throw new Error(`rig "${rig}" is in use; free it or name another with --rig`);
  }
  throw new Error(`could not check in on "${rig}": HTTP ${res.status} ${res.body.error ?? res.body.status ?? ""}`);
}

async function main() {
  if (shots) mkdirSync(shots, { recursive: true });
  const results: Result[] = [];
  const notChecked: string[] = [];
  const browser = await chromium.launch({ channel: "chrome", headless: true });

  const open = async () => {
    const context = await browser.newContext({ reducedMotion: "reduce" });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    return { context, page: await context.newPage() };
  };

  try {
    // Nobody signed in.
    const visitor = await open();
    await visitor.page.goto(`${origin}/league`, { waitUntil: "load" });
    const round = await visitor.page
      .locator('main a[href^="/league/"]')
      .first()
      .getAttribute("href", { timeout: 2_000 })
      .catch(() => null);
    if (!round) notChecked.push("/league/[roundId] - this database has no league round");
    await check(
      visitor.page,
      [
        { label: "/", path: "/" },
        { label: "/leaderboards", path: "/leaderboards" },
        { label: "/league", path: "/league" },
        ...(round ? [{ label: "/league/[roundId]", path: round }] : []),
        { label: "/me (signed out)", path: "/me" },
        { label: "/r/[token] (signed out)", path: `/r/${rig}` },
        { label: "/r/[token] (unknown code)", path: "/r/no-such-rig" },
        { label: "/staff/login", path: "/staff/login" },
        { label: "/tv", path: "/tv" },
      ],
      results,
    );
    await visitor.context.close();

    // A driver in the seat, under each long name.
    for (const name of [SHORT_NAME, LONG_NAME, LONG_WORD]) {
      const driver = await open();
      await signIn(driver.page, name);
      await checkIn(driver.page);
      try {
        await check(
          driver.page,
          [
            { label: `/me (on a rig, "${name}")`, path: "/me", seated: name },
            { label: `/r/[token] (signed in, "${name}")`, path: `/r/${rig}` },
          ],
          results,
        );
      } finally {
        await post(driver.page, "/api/session/end");
      }
      await check(driver.page, [{ label: `/me (not on a rig, "${name}")`, path: "/me" }], results);
      await driver.context.close();
    }

    // Staff.
    const staff = await open();
    const signedIn = await post(staff.page, "/api/staff/login", { email: staffEmail, password: staffPassword });
    if (!signedIn.ok) {
      throw new Error(`staff sign-in failed (HTTP ${signedIn.status}); pass --staff-email and --staff-password`);
    }
    await check(
      staff.page,
      [
        { label: "/staff", path: "/staff" },
        { label: "/staff/rigs", path: "/staff/rigs" },
      ],
      results,
    );
    await staff.context.close();
  } finally {
    await browser.close();
    if (boxesFile) writeFileSync(boxesFile, `${JSON.stringify(results, null, 2)}\n`);
  }

  for (const line of notChecked) console.log(`not checked: ${line}`);
  const failed = results.filter((result) => result.problems.length > 0);
  if (failed.length > 0) {
    throw new Error(`${failed.length} of ${results.length} page views failed`);
  }
  console.log(`ok - nothing under the Screens button in ${results.length} page views`);
}

main().catch((error) => {
  console.error(`FAIL ${(error as Error).message}`);
  process.exit(1);
});

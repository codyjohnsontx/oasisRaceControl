import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * `/me` on a phone: the floating Screens button sits in the corner where the
 * page puts End session, and it covered that button until the page started
 * under it. This suite has no layout, so it pins the two halves a browser
 * then joins - the page asks for the room, and the stylesheet defines it.
 * That the room is enough, at every width and with a long name, is measured
 * by `npm run screens:check`, which needs a running server and a browser.
 *
 * `next/navigation` is stubbed: the server render here has no app router, and
 * the page only uses it to refresh.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

const { Portal } = await import("./portal");

/** The longest name the sign-up takes, with no space to wrap at. */
const LONG_WORD = "Wolfeschlegelsteinhausen";

function render(activeRigNumber: number | null): string {
  return renderToStaticMarkup(
    <Portal displayName={LONG_WORD} isGuest={false} activeRigNumber={activeRigNumber} initialLaps={[]} />,
  );
}

const classesOf = (html: string, pattern: RegExp) => (html.match(pattern)?.[1] ?? "").split(" ");

describe("Portal and the Screens button", () => {
  it("starts the page under the button, and hands the padding back at lg", () => {
    const main = classesOf(render(1), /^<main class="([^"]*)"/);
    expect(main).toContain("below-screens-button");
    expect(main).toContain("lg:pt-5");
  });

  it("is a rule the stylesheet defines", () => {
    const css = readFileSync(resolve(__dirname, "../app/globals.css"), "utf8");
    expect(css).toMatch(/@utility below-screens-button \{\s*padding-top:/);
  });

  it("lets a long name give way so End session stays whole", () => {
    const html = render(1);
    expect(classesOf(html, /<h1 class="([^"]*)">Wolfeschlegelsteinhausen<\/h1>/)).toContain("break-words");
    expect(classesOf(html, /<button type="button" class="([^"]*)">End session<\/button>/)).toContain("shrink-0");
  });

  it("offers End session only to a driver on a rig", () => {
    expect(render(null)).not.toContain("End session");
  });
});

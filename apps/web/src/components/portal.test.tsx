import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Who `/me` offers End session to. Where that button sits - clear of the
 * floating Screens button and whole beside a long name - is layout, which this
 * suite does not have: `npm run screens:check` measures it in a browser.
 *
 * `next/navigation` is stubbed: the server render here has no app router, and
 * the page only uses it to refresh.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

const { Portal } = await import("./portal");

function render(activeRigNumber: number | null): string {
  return renderToStaticMarkup(
    <Portal displayName="Jo Park" isGuest={false} activeRigNumber={activeRigNumber} initialLaps={[]} />,
  );
}

describe("Portal", () => {
  it("offers End session only to a driver on a rig", () => {
    expect(render(1)).toContain("End session");
    expect(render(null)).not.toContain("End session");
  });
});

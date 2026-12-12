import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ProjectTabs, ProjectTabsPlaceholder, tabRowFor } from "./ProjectTabs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const nav = vi.hoisted(() => ({ pathname: "/p/BIL" }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname }));
// A plain anchor: the app router context next/link needs does not exist in jsdom.
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(pathname: string, props: Partial<React.ComponentProps<typeof ProjectTabs>> = {}) {
  nav.pathname = pathname;
  act(() => root.render(<ProjectTabs projectKey="BIL" fase2 fase3 intakePending={0} {...props} />));
  return [...host.querySelectorAll("a")];
}
const names = (links: HTMLAnchorElement[]) => links.map((a) => a.getAttribute("aria-label") ?? a.textContent);
const current = (links: HTMLAnchorElement[]) => links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);

describe("ProjectTabs", () => {
  test("tabs link to /p/KEY, /cycles, /modules, /intake, /pages, /archive with aria-current on the active one", () => {
    let links = render("/p/BIL");
    expect(names(links)).toEqual(["Task", "Siklus", "Modul", "Intake", "Halaman", "Arsip"]);
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/p/BIL", "/p/BIL/cycles", "/p/BIL/modules", "/p/BIL/intake", "/p/BIL/pages", "/p/BIL/archive"]);
    expect(current(links)).toEqual(["Task"]);
    expect(host.querySelector("nav")?.getAttribute("aria-label")).toBe("Bagian proyek");

    expect(current(render("/p/BIL/cycles"))).toEqual(["Siklus"]);
    expect(current(render("/p/BIL/cycles/0192-abc"))).toEqual(["Siklus"]); // a cycle's own page keeps the tab
    expect(current(render("/p/BIL/modules"))).toEqual(["Modul"]);
    expect(current(render("/p/BIL/intake"))).toEqual(["Intake"]);
    expect(current(render("/p/BIL/pages"))).toEqual(["Halaman"]);
    expect(current(render("/p/BIL/pages/0192-abc"))).toEqual(["Halaman"]); // an open page, the trash
    expect(current(render("/p/BIL/archive"))).toEqual(["Arsip"]);
    // Settings and import are not a tab: none is current (the ⚙ link is).
    expect(current(render("/p/BIL/settings"))).toEqual([]);
    expect(current(render("/p/BIL/import"))).toEqual([]);
    // The route may carry the key in lower case or escaped.
    links = render("/p/bil/archive");
    expect(current(links)).toEqual(["Arsip"]);
  });

  test("intake badge reads 'Intake, 5 menunggu' and is hidden at 0", () => {
    let links = render("/p/BIL", { intakePending: 5 });
    const intake = links[3];
    expect(intake.getAttribute("aria-label")).toBe("Intake, 5 menunggu");
    expect(intake.textContent).toBe("Intake5");

    links = render("/p/BIL", { intakePending: 0 });
    expect(links[3].getAttribute("aria-label")).toBeNull();
    expect(links[3].textContent).toBe("Intake");

    links = render("/p/BIL", { intakePending: 120 });
    expect(links[3].getAttribute("aria-label")).toBe("Intake, 120 menunggu");
    expect(links[3].textContent).toBe("Intake99+");
  });

  test("protocol-2 snapshot: only the Task tab", () => {
    const links = render("/p/BIL", { fase2: false, fase3: false, intakePending: 3 });
    expect(names(links)).toEqual(["Task"]);
    expect(current(links)).toEqual(["Task"]);
  });

  // Analitik (3a T15) comes between Halaman and Arsip when both lanes meet (X-13).
  test("tabs: Halaman between Intake and Analitik/Arsip; hidden when fase3 is false; 7 placeholder pills", () => {
    const order = names(render("/p/BIL"));
    expect(order.indexOf("Halaman")).toBe(order.indexOf("Intake") + 1);
    expect(order.at(-1)).toBe("Arsip");
    expect(names(render("/p/BIL", { fase3: false }))).toEqual(["Task", "Siklus", "Modul", "Intake", "Arsip"]);
    act(() => root.render(<ProjectTabsPlaceholder />));
    expect(host.querySelectorAll("span")).toHaveLength(7);
  });

  test("tabRowFor: a placeholder while the snapshot loads; then every tab on protocol 4, all but Halaman on 3, only Task below it or without access", () => {
    expect(tabRowFor({ project: null, status: "loading", fase2: false, fase3: false })).toBe("placeholder");
    expect(tabRowFor({ project: {}, status: "ready", fase2: true, fase3: true })).toBe("all");
    expect(tabRowFor({ project: {}, status: "ready", fase2: true, fase3: false })).toBe("fase2");
    expect(tabRowFor({ project: {}, status: "ready", fase2: false, fase3: false })).toBe("task");
    // A reload keeps the last snapshot (and its protocol) on screen.
    expect(tabRowFor({ project: {}, status: "error", fase2: true, fase3: true })).toBe("all");
    expect(tabRowFor({ project: {}, status: "error", fase2: true, fase3: false })).toBe("fase2");
  });

  test("tabRowFor: while the snapshot is in error every project route (pages too) keeps all tabs (the user can still move between them)", () => {
    expect(tabRowFor({ project: null, status: "error", fase2: false, fase3: false })).toBe("all");
    // No access: only Task.
    expect(tabRowFor({ project: null, status: "forbidden", fase2: false, fase3: false })).toBe("task");
  });

  test("the placeholder row has the tab row's height, no links, and is hidden from assistive technology", () => {
    act(() => root.render(<ProjectTabsPlaceholder />));
    const row = host.firstElementChild as HTMLElement;
    expect(row.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelectorAll("a")).toHaveLength(0);
    expect(row.querySelector("ul, div")?.className).toContain("h-11");
    expect(row.querySelector("ul, div")?.className).toContain("md:h-10");
  });

  test("the active tab is scrolled into view (nearest), so a phone shows it even when it sits past the edge", () => {
    const calls: unknown[] = [];
    const proto = HTMLElement.prototype as { scrollIntoView?: (o?: unknown) => void };
    const before = proto.scrollIntoView;
    proto.scrollIntoView = function (o?: unknown) {
      calls.push([(this as HTMLElement).textContent, o]);
    };
    try {
      render("/p/BIL/archive");
      expect(calls).toEqual([["Arsip", { inline: "nearest", block: "nearest" }]]);
    } finally {
      proto.scrollIntoView = before;
    }
  });
});

import { afterEach, describe, expect, test, vi } from "vitest";
import type { Json, Member } from "@/lib/types";
import { preparePrint, printPage, removePrintCopy } from "./pagePrint";

const BUDI = "01937a2c-1b2c-7d3e-8f40-00000000000b";
const members = new Map<string, Member>([[BUDI, { id: BUDI, name: "Budi" } as Member]]);
const t = (text: string, href?: unknown) => ({ type: "text", text, ...(href === undefined ? {} : { marks: [{ type: "link", attrs: { href } }] }) });
const doc = (...content: unknown[]) => ({ type: "doc", content }) as unknown as Json;
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const copy = () => document.querySelector<HTMLElement>("body > [data-print-root]");

afterEach(() => {
  removePrintCopy();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("the print copy", () => {
  test("title and content in light colours, one copy, a child of body", () => {
    preparePrint("<b>Judul</b>", doc(p(t("halo "), { type: "mention", attrs: { id: BUDI } })), members);
    preparePrint("<b>Judul</b>", doc(p(t("halo "), { type: "mention", attrs: { id: BUDI } })), members);
    expect(document.querySelectorAll("[data-print-root]")).toHaveLength(1);
    expect(copy()!.dataset.theme).toBe("light");
    expect(copy()!.querySelector("h1")!.textContent).toBe("<b>Judul</b>");
    expect(copy()!.querySelector("p")!.textContent).toBe("halo @Budi");
    expect(copy()!.querySelector('[contenteditable="true"]')).toBeNull();
  });

  test("hostile content makes no markup or script links", () => {
    preparePrint("x", doc(p(t('<img src=x onerror="alert(1)">'), t("jahat", "javascript:alert(1)")), { type: "iframe", content: [p(t("isi"))] }), members);
    expect(copy()!.querySelector("img, iframe, a, script")).toBeNull();
    expect(copy()!.textContent).toContain("isi");
  });

  test("a link says where it goes on paper, unless its text does", () => {
    preparePrint("x", doc(p(t("situs", "https://a.test/"), t(" "), t("https://b.test", "https://b.test"), t(" "), t("c@d.test", "mailto:c@d.test"), t(" "), t("surat", "mailto:c@d.test"))), members);
    expect([...copy()!.querySelectorAll("a")].map((a) => a.dataset.printHref)).toEqual(["https://a.test/", undefined, undefined, "c@d.test"]);
  });

  test("printPage names the PDF after the page and gives the tab's title back", () => {
    document.title = "Halaman · pm-app";
    const print = vi.fn(() => expect(document.title).toBe("Rapat 1 2"));
    window.print = print;
    printPage("Rapat 1/2", null, members);
    expect(print).toHaveBeenCalledTimes(1);
    expect(copy()!.querySelector("h1")!.textContent).toBe("Rapat 1/2");
    window.dispatchEvent(new Event("afterprint"));
    expect(document.title).toBe("Halaman · pm-app");
  });

  test("removePrintCopy takes it away, and the title back where afterprint never came", () => {
    document.title = "pm-app";
    window.print = vi.fn();
    printPage("A", null, members);
    printPage("A", null, members);
    removePrintCopy();
    expect(copy()).toBeNull();
    expect(document.title).toBe("pm-app");
  });
});

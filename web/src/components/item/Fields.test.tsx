import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Item } from "@/lib/types";
import { Fields, TitleField } from "./Fields";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "task", title: "t", status_id: "s", priority: "none", sort_key: "a0",
    due_date: "2026-12-20", assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

function render(it: Item, save = vi.fn(async () => true), errors = {}, fase2 = true) {
  act(() =>
    root.render(<Fields item={it} members={[]} labels={[]} current={() => it} save={save} errors={errors} disabled={false} fase2={fase2} />),
  );
  return save;
}

const byLabel = (text: string) => {
  const label = [...host.querySelectorAll("label")].find((l) => l.textContent === text);
  return label ? (document.getElementById(label.htmlFor) as HTMLInputElement) : null;
};

function typeDate(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const enter = (el: HTMLElement) => act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));

test("start date after due shows 'Tanggal mulai harus sebelum atau sama dengan tenggat.' inline", async () => {
  const save = render(item());
  const start = byLabel("Tanggal mulai")!;
  const due = byLabel("Tenggat")!;
  // "Tanggal mulai" sits next to "Tenggat".
  expect(start.closest("[data-field]")!.nextElementSibling).toBe(due.closest("[data-field]"));

  typeDate(start, "2026-12-21");
  await act(async () => enter(start));
  expect(save).not.toHaveBeenCalled();
  const alert = start.closest("[data-field]")!.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("Tanggal mulai harus sebelum atau sama dengan tenggat.");
  expect(start.getAttribute("aria-invalid")).toBe("true");
  expect(start.value).toBe("2026-12-21"); // what was typed stays next to the error

  // The same day is fine.
  typeDate(start, "2026-12-20");
  expect(start.closest("[data-field]")!.querySelector('[role="alert"]')).toBeNull();
  await act(async () => enter(start));
  expect(save).toHaveBeenCalledWith("start_date", { start_date: "2026-12-20" }, { start_date: "2026-12-20" });

  // A due date before the start date is refused on the due field.
  render(item({ start_date: "2026-12-15" }), save);
  const due2 = byLabel("Tenggat")!;
  typeDate(due2, "2026-12-10");
  await act(async () => enter(due2));
  expect(save).toHaveBeenCalledTimes(1);
  expect(due2.closest("[data-field]")!.querySelector('[role="alert"]')?.textContent).toBe("Tanggal mulai harus sebelum atau sama dengan tenggat.");
});

test("the server's invalid_dates and invalid_estimate show inline; a 1.1 api hides the new fields", () => {
  render(item(), vi.fn(async () => false), { start_date: "Tanggal mulai harus sebelum atau sama dengan tenggat.", estimate_points: "Estimasi harus angka 0–100." });
  const alerts = [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
  expect(alerts).toEqual(["Tanggal mulai harus sebelum atau sama dengan tenggat.", "Estimasi harus angka 0–100."]);

  render(item(), vi.fn(async () => true), {}, false);
  expect(byLabel("Tanggal mulai")).toBeNull();
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(byLabel("Tenggat")).not.toBeNull();
});

test("the title wraps (an auto-growing textarea): Enter saves without a newline, pasted line breaks become spaces", async () => {
  const save = vi.fn(async () => true);
  act(() => root.render(<TitleField item={item({ title: "Judul lama" })} save={save} disabled={false} />));
  const title = byLabel("Judul") as unknown as HTMLTextAreaElement;
  expect(title.tagName).toBe("TEXTAREA");
  expect(title.rows).toBe(1);

  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    set.call(title, "Judul baru\r\ndari tempelan");
    title.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(title.value).toBe("Judul baru dari tempelan");
  const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => void title.dispatchEvent(ev));
  expect(ev.defaultPrevented).toBe(true);
  expect(save).toHaveBeenCalledWith("title", { title: "Judul baru dari tempelan" }, { title: "Judul baru dari tempelan" });
});

// --- T33: "Modul" multi-select (spec §5.8)
test("Modul: a multi-select of the project's modules by name; ticking sends the full module_ids set", async () => {
  const mod = (id: string, name: string) => ({
    id, project_id: "p1", name, description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-01T00:00:00Z",
  });
  const modules = new Map([mod("m1", "Web"), mod("m2", "API"), mod("m3", "Billing")].map((m) => [m.id, m]));
  const it = item({ module_ids: ["m1", "gone"] });
  const save = vi.fn(async () => true);
  act(() =>
    root.render(<Fields item={it} members={[]} labels={[]} current={() => it} save={save} errors={{}} disabled={false} fase2 modules={modules} />),
  );
  const trigger = byLabel("Modul") as unknown as HTMLButtonElement;
  expect(trigger).not.toBeNull();
  expect(trigger.textContent).toBe("Web"); // a module deleted meanwhile is not shown
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    await Promise.resolve();
  });
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
  expect(rows.map((r) => r.textContent)).toEqual(["API", "Billing", "Web"]);
  expect(rows[2].getAttribute("aria-checked")).toBe("true");
  act(() => rows[0].click());
  // An id the store no longer knows (deleted meanwhile) is not sent back: the api would refuse it as new.
  expect(save).toHaveBeenCalledWith("modules", { module_ids: ["m1", "m2"] }, { module_ids: ["m1", "m2"] });

  // Without modules (a 1.1 api, or none passed) there is no field; a reload in flight disables it.
  act(() => root.render(<Fields item={it} members={[]} labels={[]} current={() => it} save={save} errors={{}} disabled={false} fase2={false} modules={modules} />));
  expect(byLabel("Modul")).toBeNull();
  act(() =>
    root.render(<Fields item={it} members={[]} labels={[]} current={() => it} save={save} errors={{ modules: "Modul tidak valid." }} disabled fase2 modules={modules} />),
  );
  expect((byLabel("Modul") as unknown as HTMLButtonElement).disabled).toBe(true);
  expect(host.textContent).toContain("Modul tidak valid.");
});

// One-line summaries (Penerima tugas, Label, Modul): the first value, then "+N" naming the rest.
test("multi-select summaries: 1 value as is; 2 and 4 values show the first and +N with the rest in its aria-label", () => {
  const members = ["Ani", "Budi", "Citra", "Dewi"].map((name, i) => ({ id: `u${i}`, name, handle: name.toLowerCase(), avatar_color: "#123456", role: "member" as const }));
  const labels = ["bug", "ui", "api", "perf"].map((name, i) => ({ id: `l${i}`, name, color: "#ff0000" }));
  const modules = new Map(
    ["Ekspor", "Laporan", "Pembayaran", "Web"].map((name, i) => [
      `m${i}`,
      { id: `m${i}`, project_id: "p1", name, description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-01T00:00:00Z" },
    ]),
  );
  const summary = (label: string) => {
    const trigger = byLabel(label) as unknown as HTMLButtonElement;
    const more = trigger.querySelector<HTMLElement>("[data-summary-more]");
    return { text: trigger.textContent, more: more ? [more.textContent, more.getAttribute("aria-label")] : null };
  };
  const show = (n: number) => {
    const ids = (p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`);
    const it = item({ assignee_ids: ids("u"), label_ids: ids("l"), module_ids: ids("m") });
    act(() =>
      root.render(
        <Fields item={it} members={members} labels={labels as never} current={() => it} save={vi.fn(async () => true)} errors={{}} disabled={false} fase2 modules={modules} />,
      ),
    );
  };

  show(1);
  expect(summary("Penerima tugas")).toEqual({ text: "AAni", more: null });
  expect(summary("Label")).toEqual({ text: "bug", more: null });
  expect(summary("Modul")).toEqual({ text: "Ekspor", more: null });

  show(2);
  expect(summary("Penerima tugas").more).toEqual(["+1", "dan 1 penerima tugas lain: Budi"]);
  expect(summary("Label").more).toEqual(["+1", "dan 1 label lain: ui"]);
  expect(summary("Modul").more).toEqual(["+1", "dan 1 modul lain: Laporan"]);

  show(4);
  expect(summary("Penerima tugas")).toEqual({ text: "AAni+3", more: ["+3", "dan 3 penerima tugas lain: Budi, Citra, Dewi"] });
  expect(summary("Label")).toEqual({ text: "bug+3", more: ["+3", "dan 3 label lain: ui, api, perf"] });
  expect(summary("Modul")).toEqual({ text: "Ekspor+3", more: ["+3", "dan 3 modul lain: Laporan, Pembayaran, Web"] });
});

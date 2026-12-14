import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_CSV_BYTES, type CsvSource, type Preview, type Result } from "@/lib/csvImport";
import { readImportMark } from "@/lib/importRun";
import type { Member, Status, StatusCategory } from "@/lib/types";
import { CsvImportWizard } from "./CsvImportWizard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const st = (id: string, name: string, category: StatusCategory, position: number): Status => ({ id, name, category, position, color: "#047857" });
const statuses = [st("todo", "To Do", "unstarted", 1), st("wait", "Menunggu Konfirmasi", "awaiting_confirmation", 2), st("done", "Done", "done", 3)];
const members: Member[] = [{ id: "u1", name: "Rina Contoh", handle: "rina", avatar_color: "", role: "member" }];
const project = { id: "p1", key: "BIL", name: "Billing", emoji: "🚀" };

const preview = (over: Partial<Preview> = {}): Preview => ({
  source: "jira",
  issues: 12,
  comments: 3,
  statuses: [
    { name: "Open", count: 7, suggested_status_id: "todo", suggested_category: "unstarted" },
    { name: "Aneh", count: 5, suggested_status_id: null, suggested_category: "" },
  ],
  people: [
    { key: "a1", name: "Rina Contoh", count: 4, suggested_user_id: "u1" },
    { key: "a2", name: "Zed", count: 1, suggested_user_id: null },
  ],
  labels: [{ name: "ux", count: 2, exists: false }],
  modules: [],
  cycles: [],
  duplicates: 2,
  duplicates_deleted: 1,
  warnings: [{ row: 4, code: "parent_missing", message: "Induk issue tidak ada di berkas; issue diimpor tanpa induk." }],
  notes: ["Kolom yang tidak diimpor: Watchers (1)."],
  ...over,
});
const done: Result = {
  imported_items: 10, imported_comments: 3, skipped: 0, duplicates: 2, duplicates_deleted: 1,
  created_labels: 1, created_modules: 0, created_cycles: 0, warnings: [],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (source: CsvSource = "jira", over: Partial<React.ComponentProps<typeof CsvImportWizard>> = {}) =>
  act(() => root.render(<CsvImportWizard project={project} source={source} statuses={statuses} members={members} userId="me" {...over} />));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const button = (name: string | RegExp) =>
  [...host.querySelectorAll("button")].find((b) => (typeof name === "string" ? b.textContent === name : name.test(b.textContent ?? "")));
const link = (name: string) => [...host.querySelectorAll("a")].find((a) => a.textContent === name);
const click = async (name: string | RegExp) => {
  const b = button(name);
  if (!b) throw new Error(`no button ${name}; have: ${[...host.querySelectorAll("button")].map((x) => x.textContent).join(" | ")}`);
  act(() => b.click());
  await settle();
};
async function pick(file: File) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  act(() => void input.dispatchEvent(new Event("change", { bubbles: true })));
  await settle();
}
const selectOf = (name: string) => {
  const row = [...host.querySelectorAll<HTMLElement>("[data-mapping-row]")].find((r) => r.dataset.mappingRow === name);
  if (!row) throw new Error(`no row ${name}`);
  return row.querySelector("select")!;
};
function choose(name: string, value: string) {
  const s = selectOf(name);
  act(() => {
    s.value = value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const csv = (name = "ekspor.csv") => new File(["Summary,Issue key\na,A-1"], name, { type: "text/csv" });

/** Berkas → Tinjau with every status mapped. */
async function toReview(p = preview()) {
  fetchMock.mockResolvedValueOnce(json(p));
  await pick(csv());
  await click("Lanjut");
  for (const s of p.statuses) if (!s.suggested_status_id) choose(s.name, "todo");
  await click("Lanjut");
  await click("Lanjut");
  await click("Lanjut");
}

describe("Berkas", () => {
  test("a 21 MB file is refused in the browser before any request", async () => {
    render();
    const big = csv("besar.csv");
    Object.defineProperty(big, "size", { value: MAX_CSV_BYTES + 1024 * 1024 });
    await pick(big);
    expect(host.textContent).toContain("Berkas terlalu besar (maks. 20 MB).");
    expect(button("Lanjut")!.disabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("the file is only sent when the user presses Lanjut, and only once for the same file", async () => {
    render();
    await pick(csv());
    expect(host.textContent).toContain("ekspor.csv");
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json(preview()));
    await click("Lanjut");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await click("Kembali");
    await click("Lanjut");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll("[data-mapping-row]")).toHaveLength(2);
  });

  test("a refused preview shows the api's message with Coba lagi", async () => {
    render();
    await pick(csv());
    fetchMock.mockResolvedValueOnce(refusal(429, "import_busy", "Impor lain sedang berjalan. Coba lagi sebentar lagi."));
    await click("Lanjut");
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Impor lain sedang berjalan. Coba lagi sebentar lagi.");
    fetchMock.mockResolvedValueOnce(json(preview()));
    await click("Coba lagi");
    expect(host.textContent).toContain("Petakan semua status dulu.");
  });

  test("Batal stops a preview; the file stays chosen", async () => {
    render();
    await pick(csv());
    fetchMock.mockImplementationOnce((_url, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("x", "AbortError")))));
    await click("Lanjut");
    expect(host.textContent).toContain("Membaca berkas…");
    await click("Batal");
    expect(host.textContent).not.toContain("Membaca berkas…");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(button("Lanjut")!.disabled).toBe(false);
  });

  test("leaving the page stops a preview that is still running, so it frees the api's import slot", async () => {
    render();
    await pick(csv());
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url, init) => {
      signal = init.signal!;
      return new Promise(() => {});
    });
    await click("Lanjut");
    expect(signal!.aborted).toBe(false);
    act(() => root.render(null));
    expect(signal!.aborted).toBe(true);
  });

  test("a file of another kind cannot be sent again: it needs another file", async () => {
    render();
    await pick(csv());
    fetchMock.mockResolvedValueOnce(refusal(422, "not_jira_csv", "Berkas bukan ekspor CSV Jira (kolom Summary dan Issue key tidak ditemukan)."));
    await click("Lanjut");
    expect(host.textContent).toContain("Berkas bukan ekspor CSV Jira");
    expect(button("Coba lagi")).toBeUndefined();
    expect(button("Lanjut")!.disabled).toBe(true);
    await pick(csv("benar.csv"));
    expect(button("Lanjut")!.disabled).toBe(false);
  });

  test("a file that was imported before in full stops at step 1 with the sentence", async () => {
    render();
    await pick(csv());
    fetchMock.mockResolvedValueOnce(json(preview({ duplicates: 12, duplicates_deleted: 1 })));
    await click("Lanjut");
    expect(host.textContent).toContain("Semua issue di berkas ini sudah pernah diimpor. Tidak ada task baru.");
    expect(host.textContent).toContain("1 di antaranya sudah dihapus dari proyek ini dan tidak dibuat ulang.");
    expect(link("Buka papan")!.getAttribute("href")).toBe("/p/BIL");
    expect(host.querySelectorAll("[data-mapping-row]")).toHaveLength(0);
  });
});

describe("Status", () => {
  test("Lanjut stays disabled with 'Petakan semua status dulu.' until every status is mapped; Triage needs none when triage_to_intake", async () => {
    render("linear");
    fetchMock.mockResolvedValueOnce(
      json(
        preview({
          source: "linear",
          statuses: [
            { name: "Todo", count: 3, suggested_status_id: null, suggested_category: "" },
            { name: "Triage", count: 1, suggested_status_id: null, suggested_category: "" },
          ],
        }),
      ),
    );
    await pick(csv());
    await click("Lanjut");
    expect(button("Lanjut")!.disabled).toBe(true);
    expect(host.textContent).toContain("Petakan semua status dulu.");
    expect([...selectOf("Todo").options].map((o) => o.textContent)).not.toContain("Menunggu Konfirmasi");
    choose("Todo", "todo");
    expect(button("Lanjut")!.disabled).toBe(false);
    expect(host.textContent).not.toContain("Petakan semua status dulu.");

    // Turning the Intake option off makes Triage an ordinary status again.
    await click("Lanjut");
    await click("Lanjut");
    const triage = [...host.querySelectorAll<HTMLLabelElement>("label")].find((l) => l.textContent!.includes("Jadikan issue Triage permintaan Intake"))!;
    act(() => triage.querySelector("input")!.click());
    expect(button("Lanjut")!.disabled).toBe(true);
    expect(host.textContent).toContain("Petakan semua status dulu.");
    await click("Ke langkah Status");
    choose("Triage", "todo");
    expect(button("Lanjut")!.disabled).toBe(false);
  });

  test("a status deleted from the project meanwhile is unmapped again", async () => {
    render();
    fetchMock.mockResolvedValueOnce(json(preview()));
    await pick(csv());
    await click("Lanjut");
    choose("Aneh", "done");
    expect(button("Lanjut")!.disabled).toBe(false);
    render("jira", { statuses: statuses.slice(0, 2) });
    expect(button("Lanjut")!.disabled).toBe(true);
  });
});

describe("large files", () => {
  const people = Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, name: `Orang ${i + 1}`, count: 1, suggested_user_id: null }));
  const typeIn = (value: string) => {
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  test("200 people: searchable, the rest on request, all reach the import", async () => {
    render();
    fetchMock.mockResolvedValueOnce(json(preview({ people })));
    await pick(csv());
    await click("Lanjut");
    choose("Aneh", "done");
    await click("Lanjut");
    expect(host.textContent).toContain("0 dari 200 orang dipetakan.");
    expect(host.querySelectorAll("[data-mapping-row]")).toHaveLength(100);
    typeIn("orang 173");
    expect(host.querySelectorAll("[data-mapping-row]")).toHaveLength(1);
    choose("Orang 173", "u1");
    typeIn("");
    await click("Tampilkan lagi");
    expect(host.querySelectorAll("[data-mapping-row]")).toHaveLength(200);
    expect(selectOf("Orang 173").value).toBe("u1");
    await click("Lanjut");
    await click("Lanjut");
    expect(host.textContent).toContain("1 dari 200 orang dipetakan ke anggota.");
  });

  test("50 statuses: one press finds the next one without a target, also behind a search", async () => {
    render();
    const many = Array.from({ length: 50 }, (_, i) => ({ name: `Status ${i + 1}`, count: 1, suggested_status_id: i === 36 ? null : "todo", suggested_category: "" }));
    fetchMock.mockResolvedValueOnce(json(preview({ statuses: many })));
    await pick(csv());
    await click("Lanjut");
    typeIn("status 1");
    await click("Ke status yang belum dipetakan (1)");
    expect(document.activeElement).toBe(selectOf("Status 37"));
    choose("Status 37", "done");
    expect(button(/belum dipetakan/)).toBeUndefined();
  });

  test("the warnings are copied whole, most important first", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render();
    await toReview(
      preview({
        warnings: [
          { row: 4, code: "parent_missing", message: "Induk issue tidak ada di berkas." },
          { row: 9, code: "duplicate_key", message: "Issue key muncul dua kali." },
        ],
      }),
    );
    expect(host.querySelector("summary")!.textContent).toContain("2 peringatan");
    await click("Salin peringatan");
    expect(writeText).toHaveBeenCalledWith("Issue key muncul dua kali. (baris 9)\nInduk issue tidak ada di berkas. (baris 4)");
    expect(host.textContent).toContain("Peringatan disalin.");
  });
});

describe("choices", () => {
  test("going back keeps them; another file keeps the options and the choices for names it also has", async () => {
    render();
    await toReview();
    await click("Kembali");
    const skip = [...host.querySelectorAll<HTMLLabelElement>("label")].find((l) => l.textContent!.startsWith("Lewati label"))!;
    act(() => skip.querySelector("input")!.click());
    await click("Kembali");
    choose("Zed", "u1");
    await click("Kembali");
    expect(selectOf("Aneh").value).toBe("todo");
    await click("Kembali");

    await pick(csv("lain.csv"));
    fetchMock.mockResolvedValueOnce(
      json(
        preview({
          statuses: [
            { name: "Aneh", count: 1, suggested_status_id: null, suggested_category: "" },
            { name: "Baru", count: 1, suggested_status_id: "done", suggested_category: "done" },
          ],
          people: [{ key: "a3", name: "Lain", count: 1, suggested_user_id: null }],
        }),
      ),
    );
    await click("Lanjut");
    expect(selectOf("Aneh").value).toBe("todo");
    expect(selectOf("Baru").value).toBe("done");
    await click("Lanjut");
    expect(selectOf("Lain").value).toBe("");
    await click("Lanjut");
    expect(host.querySelector<HTMLInputElement>('input[value="skip"]')!.checked).toBe(true);
    await click("Lanjut");
    fetchMock.mockResolvedValueOnce(json(done));
    await click("Impor 10 task");
    const form = fetchMock.mock.lastCall![1].body as FormData;
    expect(JSON.parse(form.get("mapping") as string)).toEqual({
      status_map: { Aneh: "todo", Baru: "done" },
      member_map: { a3: null },
      label_mode: "skip",
      create_modules: true,
      include_archived: false,
      triage_to_intake: true,
    });
  });
});

describe("Tinjau", () => {
  test("says what will happen before the start", async () => {
    render();
    await toReview();
    expect(host.querySelector('[data-testid="review"]')!.textContent).toBe("12 issue, 3 komentar, 2 sudah pernah diimpor");
    expect(host.textContent).toContain("Impor besar menahan perubahan di proyek ini hingga satu menit.");
    expect(host.textContent).toContain("Induk issue tidak ada di berkas");
    expect(host.textContent).toContain("Kolom yang tidak diimpor: Watchers (1).");
    expect(button("Impor 10 task")).toBeTruthy();
  });

  test("a double click on Lanjut does not go on to press the button that appears under the pointer", async () => {
    render();
    await toReview();
    const sent = fetchMock.mock.calls.length;
    act(() => void button("Impor 10 task")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(sent);
    expect(button("Impor 10 task")).toBeTruthy();
  });

  test("a double click sends one import; running says so; then the result", async () => {
    render();
    await toReview();
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const b = button("Impor 10 task")!;
    act(() => {
      b.click();
      b.click();
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2); // the preview and one import
    expect(host.textContent).toContain("Mengimpor… Jangan tutup tab ini.");
    expect(host.querySelector('[role="progressbar"]')!.hasAttribute("aria-valuenow")).toBe(false);
    expect(readImportMark("me", "p1")).toBe("jira");
    const leave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);

    await act(async () => answer(json(done)));
    await settle();
    expect(host.querySelector('[data-testid="import-result"]')!.textContent).toBe("10 task diimpor, 3 komentar. 2 dilewati karena sudah pernah diimpor.");
    expect(link("Buka papan")).toBeTruthy();
    expect(readImportMark("me", "p1")).toBeNull();
  });

  test("network error after Impor shows the UNCERTAIN state with Buka papan and Impor lagi", async () => {
    render();
    await toReview();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await click("Impor 10 task");
    expect(host.textContent).toContain(
      "Impor belum pasti selesai. Buka papan untuk memeriksa. Mengimpor lagi aman: task yang sudah masuk akan dilewati.",
    );
    expect(link("Buka papan")).toBeTruthy();
    expect(readImportMark("me", "p1")).toBe("jira"); // a reload still knows

    // Busy: the first one may still run. The message shows and the state stays uncertain.
    fetchMock.mockResolvedValueOnce(refusal(429, "import_busy", "Impor lain sedang berjalan. Coba lagi sebentar lagi."));
    await click("Impor lagi");
    expect(host.textContent).toContain("Impor lain sedang berjalan.");
    expect(host.textContent).toContain("Impor belum pasti selesai.");
    expect(readImportMark("me", "p1")).toBe("jira");

    fetchMock.mockResolvedValueOnce(json({ ...done, imported_items: 0, imported_comments: 0, duplicates: 12 }));
    await click("Impor lagi");
    expect(host.querySelector('[data-testid="import-result"]')!.textContent).toBe("Semua issue di berkas ini sudah pernah diimpor. Tidak ada task baru.");
    expect(readImportMark("me", "p1")).toBeNull();
  });

  test.each([500, 502, 504])("a %i after Impor is uncertain", async (status) => {
    render();
    await toReview();
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status }));
    await click("Impor 10 task");
    expect(host.textContent).toContain("Impor belum pasti selesai.");
  });

  test.each([
    [503, "project_busy", "Proyek sedang sibuk. Coba lagi sebentar."],
    [400, "upload_timeout", "Unggahan terlalu lama (maks. 2 menit). Periksa koneksi lalu coba lagi."],
    [409, "project_archived", "Proyek ini diarsipkan."],
    [429, "import_busy", "Impor lain sedang berjalan. Coba lagi sebentar lagi."],
  ])("%i %s is a refusal with its own message and Coba lagi", async (status, code, message) => {
    render();
    await toReview();
    fetchMock.mockResolvedValueOnce(refusal(status, code, message));
    await click("Impor 10 task");
    expect(host.querySelector('[role="alert"]')!.textContent).toContain(message);
    expect(host.textContent).not.toContain("Impor belum pasti selesai.");
    expect(readImportMark("me", "p1")).toBeNull();
    fetchMock.mockResolvedValueOnce(json(done));
    await click("Coba lagi");
    expect(host.querySelector('[data-testid="import-result"]')).toBeTruthy();
  });

  test("uncertain, then a status goes away: Impor lagi sends nothing incomplete and leads to the Status step", async () => {
    render();
    await toReview();
    await click("Kembali");
    await click("Kembali");
    await click("Kembali");
    choose("Aneh", "done");
    await click("Lanjut");
    await click("Lanjut");
    await click("Lanjut");
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await click("Impor 10 task");
    const sent = fetchMock.mock.calls.length;

    render("jira", { statuses: statuses.slice(0, 2) }); // "Done" was deleted meanwhile
    await click("Impor lagi");
    expect(fetchMock).toHaveBeenCalledTimes(sent);
    expect(selectOf("Aneh").value).toBe("");
    expect(readImportMark("me", "p1")).toBe("jira");
  });

  test("uncertain belongs to the file it happened to: another file has its own Impor button, the tab mark stays", async () => {
    render();
    await toReview();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await click("Impor 10 task");
    for (let i = 0; i < 4; i++) await click("Kembali");
    await pick(csv("lain.csv"));
    fetchMock.mockResolvedValueOnce(json(preview()));
    for (let i = 0; i < 4; i++) await click("Lanjut");
    expect(host.textContent).not.toContain("Impor belum pasti selesai.");
    expect(readImportMark("me", "p1")).toBe("jira");
    // The second file is refused: that says nothing about the first one, so a reload still warns.
    fetchMock.mockResolvedValueOnce(refusal(429, "import_busy", "Impor lain sedang berjalan. Coba lagi sebentar lagi."));
    await click("Impor 10 task");
    expect(readImportMark("me", "p1")).toBe("jira");
  });

  test("Buka papan on the uncertain card ends the warning for this tab", async () => {
    render();
    await toReview();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await click("Impor 10 task");
    const board = link("Buka papan")!;
    board.addEventListener("click", (e) => e.preventDefault()); // jsdom does not navigate
    act(() => board.click());
    expect(readImportMark("me", "p1")).toBeNull();
  });

  test("a refusal about the file keeps its reason on step Berkas and asks for another file", async () => {
    render();
    await toReview();
    fetchMock.mockResolvedValueOnce(refusal(422, "invalid_csv", "Berkas CSV tidak bisa dibaca."));
    await click("Impor 10 task");
    await click("Ke langkah Berkas");
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Berkas CSV tidak bisa dibaca.");
    expect(button("Lanjut")!.disabled).toBe(true);
  });

  test("too_many_labels leads back to Opsi", async () => {
    render();
    await toReview();
    fetchMock.mockResolvedValueOnce(refusal(422, "too_many_labels", "Impor ini akan membuat lebih dari 500 label baru."));
    await click("Impor 10 task");
    expect(host.textContent).toContain("Impor ini akan membuat lebih dari 500 label baru.");
    await click("Ke langkah Opsi");
    expect(host.querySelector('input[value="skip"]')).toBeTruthy();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

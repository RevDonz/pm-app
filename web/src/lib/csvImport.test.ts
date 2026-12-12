import { afterEach, describe, expect, test, vi } from "vitest";
import {
  MAX_CSV_BYTES,
  allStatusesMapped,
  buildMapping,
  checkCsvFile,
  defaultMemberMap,
  defaultStatusMap,
  errorStep,
  importLabel,
  isAllDuplicates,
  previewCsv,
  resultText,
  reviewText,
  runImport,
  unmappedStatuses,
  warningGroups,
  warningsCount,
  warningsText,
  type Preview,
  type Result,
} from "./csvImport";
import { ApiError } from "./api";
import type { Member, Status } from "./types";

const preview = (over: Partial<Preview> = {}): Preview => ({
  source: "jira",
  issues: 1240,
  comments: 3122,
  statuses: [
    { name: "To Do", count: 3, suggested_status_id: "s-todo", suggested_category: "unstarted" },
    { name: "Aneh", count: 1, suggested_status_id: null, suggested_category: "" },
  ],
  people: [],
  labels: [],
  modules: [],
  cycles: [],
  duplicates: 10,
  duplicates_deleted: 0,
  warnings: [],
  notes: [],
  ...over,
});
const result = (over: Partial<Result> = {}): Result => ({
  imported_items: 1230,
  imported_comments: 3122,
  skipped: 0,
  duplicates: 10,
  duplicates_deleted: 0,
  created_labels: 0,
  created_modules: 0,
  created_cycles: 0,
  warnings: [],
  ...over,
});
const statuses: Status[] = [
  { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" },
  { id: "s-wait", name: "Menunggu Konfirmasi", category: "awaiting_confirmation", position: 2, color: "#000" },
];

afterEach(() => vi.unstubAllGlobals());

describe("defaultStatusMap", () => {
  test("defaultStatusMap never proposes a Menunggu Konfirmasi status", () => {
    const p = preview({
      statuses: [
        { name: "To Do", count: 1, suggested_status_id: "s-todo", suggested_category: "unstarted" },
        { name: "UAT", count: 1, suggested_status_id: "s-wait", suggested_category: "awaiting_confirmation" },
        { name: "Menunggu Konfirmasi", count: 1, suggested_status_id: "s-wait", suggested_category: "" },
      ],
    });
    // From the preview alone the category tells; with the project's statuses the id does too.
    expect(defaultStatusMap(p)).not.toHaveProperty("UAT");
    expect(defaultStatusMap(p, statuses)).toEqual({ "To Do": "s-todo" });
  });

  test("a suggestion that left the project is not used", () => {
    const p = preview({ statuses: [{ name: "Lama", count: 1, suggested_status_id: "gone", suggested_category: "done" }] });
    expect(defaultStatusMap(p, statuses)).toEqual({});
  });

  test("names such as constructor and __proto__ are only names", () => {
    const p = preview({
      statuses: [
        { name: "constructor", count: 1, suggested_status_id: null, suggested_category: "" },
        { name: "__proto__", count: 1, suggested_status_id: "s-todo", suggested_category: "unstarted" },
      ],
    });
    const map = defaultStatusMap(p, statuses);
    expect(allStatusesMapped(p, map, true)).toBe(false);
    expect(unmappedStatuses(p, map, true)).toEqual(["constructor"]);
    expect(JSON.parse(JSON.stringify(map))["__proto__"]).toBe("s-todo");
  });
});

describe("allStatusesMapped", () => {
  test("every status needs a target", () => {
    const p = preview();
    expect(allStatusesMapped(p, { "To Do": "s-todo" }, false)).toBe(false);
    expect(allStatusesMapped(p, { "To Do": "s-todo", Aneh: "" }, false)).toBe(false);
    expect(allStatusesMapped(p, { "To Do": "s-todo", Aneh: "s-todo" }, false)).toBe(true);
  });
  test("Linear's Triage needs none only while it becomes an Intake request", () => {
    const p = preview({ source: "linear", statuses: [{ name: "Triage", count: 1, suggested_status_id: null, suggested_category: "" }] });
    expect(allStatusesMapped(p, {}, true)).toBe(true);
    expect(allStatusesMapped(p, {}, false)).toBe(false);
    expect(allStatusesMapped({ ...p, source: "jira" }, {}, true)).toBe(false);
  });
});

test("defaultMemberMap keeps suggestions that can see the project, else null", () => {
  const members: Member[] = [{ id: "u1", name: "Rina", handle: "rina", avatar_color: "", role: "member" }];
  const p = preview({
    people: [
      { key: "a", name: "Rina", count: 2, suggested_user_id: "u1" },
      { key: "b", name: "Budi", count: 1, suggested_user_id: "u9" },
      { key: "c", name: "Zed", count: 1, suggested_user_id: null },
    ],
  });
  expect(defaultMemberMap(p, members)).toEqual({ a: "u1", b: null, c: null });
});

describe("texts", () => {
  test("reviewText", () => {
    expect(reviewText(preview())).toBe("1.240 issue, 3.122 komentar, 10 sudah pernah diimpor");
    expect(reviewText(preview({ duplicates: 0 }))).toBe("1.240 issue, 3.122 komentar");
  });

  test("resultText: imported, duplicates, and the all-duplicates sentence", () => {
    expect(resultText(result())).toBe("1.230 task diimpor, 3.122 komentar. 10 dilewati karena sudah pernah diimpor.");
    expect(resultText(result({ duplicates: 0 }))).toBe("1.230 task diimpor, 3.122 komentar.");
    expect(resultText(result({ skipped: 2, duplicates: 0 }))).toBe("1.230 task diimpor, 3.122 komentar. 2 dilewati karena diarsipkan di sumbernya.");
    expect(resultText(result({ imported_items: 0, imported_comments: 0 }))).toBe("Semua issue di berkas ini sudah pernah diimpor. Tidak ada task baru.");
  });

  test("resultText does not claim all were imported before when some were skipped for another reason", () => {
    expect(resultText(result({ imported_items: 0, imported_comments: 0, duplicates: 4, skipped: 1 }))).toBe(
      "Tidak ada task baru. 4 dilewati karena sudah pernah diimpor. 1 dilewati karena diarsipkan di sumbernya.",
    );
  });

  test("the button never counts duplicates, and says 'hingga' where archived issues may be left out", () => {
    expect(importLabel(preview())).toBe("Impor 1.230 task");
    expect(importLabel(preview({ source: "linear" }))).toBe("Impor hingga 1.230 task");
    expect(isAllDuplicates(preview({ issues: 10 }))).toBe(true);
    expect(isAllDuplicates(preview({ issues: 0, duplicates: 0 }))).toBe(false);
  });
});

describe("warnings", () => {
  const ws = [
    { row: 2, code: "invalid_date", message: "Tanggal di kolom Due Date tidak bisa dibaca; dikosongkan." },
    { row: 9, code: "invalid_date", message: "Tanggal di kolom Due Date tidak bisa dibaca; dikosongkan." },
    { code: "sprint_ignored", message: "Kolom Sprint tidak diimpor." },
    { code: "more_warnings", message: "…dan 1.200 peringatan lain." },
    { row: 7, code: "duplicate_key", message: "Issue key muncul dua kali; baris berikutnya dilewati." },
  ];
  test("what was left out first, then the whole file, then changed fields; the summary last", () => {
    expect(warningGroups(ws).map((g) => [g.code, g.rows])).toEqual([
      ["duplicate_key", [7]],
      ["sprint_ignored", []],
      ["invalid_date", [2, 9]],
      ["more_warnings", []],
    ]);
  });
  test("the copied text has every warning and row; the count is honest about the cut", () => {
    expect(warningsText(ws)).toBe(
      [
        "Issue key muncul dua kali; baris berikutnya dilewati. (baris 7)",
        "Kolom Sprint tidak diimpor.",
        "Tanggal di kolom Due Date tidak bisa dibaca; dikosongkan. (baris 2, 9)",
        "…dan 1.200 peringatan lain.",
      ].join("\n"),
    );
    expect(warningsCount(ws)).toBe("Lebih dari 4 peringatan");
    expect(warningsCount(ws.slice(0, 3))).toBe("3 peringatan");
  });
});

test("checkCsvFile refuses before any request", () => {
  const big = new File([], "a.csv");
  Object.defineProperty(big, "size", { value: MAX_CSV_BYTES + 1 });
  expect(checkCsvFile(big)).toBe("Berkas terlalu besar (maks. 20 MB).");
  expect(checkCsvFile(new File([], "a.csv"))).toBe("Berkas ini kosong.");
  expect(checkCsvFile(new File(["a"], "a.csv"))).toBeNull();
});

test("errorStep leads back to the step that can fix a refusal", () => {
  const e = (code: string, message = "") => new ApiError(422, code, message);
  expect(errorStep(e("too_many_labels"))).toBe(3);
  expect(errorStep(e("too_many_modules"))).toBe(3);
  expect(errorStep(e("invalid_mapping", "Petakan semua status dulu."))).toBe(1);
  expect(errorStep(e("invalid_mapping", "Status Menunggu Konfirmasi tidak bisa jadi tujuan impor."))).toBe(1);
  expect(errorStep(e("invalid_mapping", "Anggota yang dipilih tidak punya akses ke proyek ini."))).toBe(2);
  expect(errorStep(e("not_jira_csv"))).toBe(0);
  expect(errorStep(e("import_busy"))).toBeNull();
});

describe("requests", () => {
  function stub(body: unknown) {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  test("the preview sends the raw file as text/csv", async () => {
    const fetch = stub(preview());
    const file = new File(["a,b"], "a.csv", { type: "application/vnd.ms-excel" });
    await previewCsv("p1", "jira", file);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/projects/p1/import/jira/preview");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(file);
    expect(new Headers(init.headers).get("Content-Type")).toBe("text/csv");
  });
  test("the import sends the csv and mapping parts and lets the browser set the boundary", async () => {
    const fetch = stub(result());
    const file = new File(["a,b"], "a.csv");
    const mapping = buildMapping({ statusMap: { A: "s" }, memberMap: { x: null }, labelMode: "skip", createModules: true, includeArchived: false, triageToIntake: true });
    await runImport("p1", "linear", file, mapping);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/projects/p1/import/linear");
    expect(new Headers(init.headers).get("Content-Type")).toBeNull();
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(["csv", "mapping"]);
    expect(JSON.parse(form.get("mapping") as string)).toEqual({
      status_map: { A: "s" },
      member_map: { x: null },
      label_mode: "skip",
      create_modules: true,
      include_archived: false,
      triage_to_intake: true,
    });
  });
});

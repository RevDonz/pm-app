import { describe, expect, test } from "vitest";
import { auditQuery, emailKindText, emailStatusText, exportUrl, targetHref, targetText, type AuditTarget } from "./audit";

describe("auditQuery", () => {
  test("only what is set, trimmed, encoded", () => {
    expect(auditQuery({ user: "", group: "auth", q: "  a&b " })).toBe("?group=auth&q=a%26b");
    expect(auditQuery({ user: "", q: "" })).toBe("");
    expect(auditQuery({ group: "task" }, { cursor: "" })).toBe("?group=task");
    expect(auditQuery({ group: "task" }, { cursor: "abc" })).toBe("?group=task&cursor=abc");
  });
});

describe("exportUrl", () => {
  test("the CSV of the tab, with the filter on screen and never a cursor", () => {
    expect(exportUrl("aktivitas", { group: "member", from: "2026-12-01" })).toBe("/api/admin/audit/events.csv?group=member&from=2026-12-01");
    expect(exportUrl("email", { status: "failed" })).toBe("/api/admin/audit/emails.csv?status=failed");
    expect(exportUrl("email", {})).toBe("/api/admin/audit/emails.csv");
  });
});

describe("targets", () => {
  const t = (over: Partial<AuditTarget>): AuditTarget => ({ type: "task", label: "Judul", live: true, project_key: "AUD", item_key: "AUD-3", id: "i1", ...over });
  test("a live task, page or project links; a gone one or another kind does not", () => {
    expect(targetHref(t({}))).toBe("/p/AUD?item=AUD-3");
    expect(targetHref(t({ type: "page" }))).toBe("/p/AUD/pages/i1");
    expect(targetHref(t({ type: "project" }))).toBe("/p/AUD");
    expect(targetHref(t({ live: false }))).toBeNull();
    expect(targetHref(t({ type: "user" }))).toBeNull();
    expect(targetHref(t({ project_key: undefined }))).toBeNull();
  });
  test("the text names the task by key and title", () => {
    expect(targetText(t({}))).toBe("AUD-3 Judul");
    expect(targetText(t({ item_key: undefined, label: "" }))).toBe("–");
  });
});

test("email kinds and statuses are Indonesian; an unknown kind shows as it is", () => {
  expect(emailKindText("invite")).toBe("Undangan");
  expect(emailKindText("baru_nanti")).toBe("baru_nanti");
  expect(emailStatusText("sent")).toBe("Terkirim");
  expect(emailStatusText("queued")).toBe("Antre");
  expect(emailStatusText("failed")).toBe("Gagal");
});

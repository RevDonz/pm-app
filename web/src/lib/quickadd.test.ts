import { describe, expect, test } from "vitest";
import { parseQuickAdd } from "./quickadd";

const ctx = {
  members: [
    { id: "u-rd", handle: "rd" },
    { id: "u-ani", handle: "Ani" },
  ],
};

describe("parseQuickAdd", () => {
  test("parseQuickAdd extracts tokens", () => {
    expect(parseQuickAdd("Invoice ganda QRIS !bug @rd #tinggi req: Sari@Kantor.ID", ctx)).toEqual({
      title: "Invoice ganda QRIS",
      type: "bug",
      assigneeIds: ["u-rd"],
      priority: "high",
      requesterEmail: "sari@kantor.id",
    });
  });

  test("parseQuickAdd keeps unknown @handle in title and flags bad email", () => {
    const r = parseQuickAdd("Cek laporan @tidakada req:bukan-email", ctx);
    expect(r.title).toBe("Cek laporan @tidakada");
    expect(r.assigneeIds).toEqual([]);
    expect(r.error).toBe("invalid_requester_email");
    expect(r.requesterEmail).toBeUndefined();
  });

  test("plain text has no tokens and whitespace is collapsed", () => {
    expect(parseQuickAdd("  Satu   dua \t tiga  ", ctx)).toEqual({ title: "Satu dua tiga", assigneeIds: [] });
  });

  test("req: accepts spaces after the colon, and tokens may come first", () => {
    expect(parseQuickAdd("req:   a@b.co Perbaiki login", ctx)).toEqual({
      title: "Perbaiki login",
      assigneeIds: [],
      requesterEmail: "a@b.co",
    });
  });

  test("req: with nothing after it is an invalid email", () => {
    const r = parseQuickAdd("Judul req:", ctx);
    expect(r.error).toBe("invalid_requester_email");
    expect(r.title).toBe("Judul");
  });

  test("handles are case-insensitive and de-duplicated; several people allowed", () => {
    const r = parseQuickAdd("Rapat @ANI @rd @ani", ctx);
    expect(r.assigneeIds).toEqual(["u-ani", "u-rd"]);
    expect(r.title).toBe("Rapat");
  });

  test("type and priority tokens: case-insensitive, last one wins", () => {
    expect(parseQuickAdd("A !Fitur !task #Rendah #MENDESAK", ctx)).toEqual({
      title: "A",
      type: "task",
      assigneeIds: [],
      priority: "urgent",
    });
    expect(parseQuickAdd("A !fitur #sedang", ctx)).toMatchObject({ type: "feature", priority: "medium" });
    expect(parseQuickAdd("A #rendah", ctx).priority).toBe("low");
  });

  test("unknown ! and # tokens stay in the title", () => {
    expect(parseQuickAdd("Naik ke #1 !penting", ctx).title).toBe("Naik ke #1 !penting");
  });

  test("an email inside the text is not mistaken for a handle", () => {
    expect(parseQuickAdd("Hubungi budi@x.id soal ini", ctx).title).toBe("Hubungi budi@x.id soal ini");
  });

  test("email is trimmed and lowercased; an email with a space inside is invalid", () => {
    expect(parseQuickAdd("T req:  SARI@X.ID", ctx).requesterEmail).toBe("sari@x.id");
    expect(parseQuickAdd("T req:a@@b.c", ctx).error).toBe("invalid_requester_email");
  });
});

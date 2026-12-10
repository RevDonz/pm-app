import { describe, expect, test } from "vitest";
import { KEY_ERROR, suggestKey, validateKey } from "./projectKey";

describe("suggestKey", () => {
  const table: Array<[string, string]> = [
    ["Billing Portal", "BP"],
    ["Billing", "BILL"],
    ["Billing Portal Baru", "BPB"],
    ["  ERP   lintas ", "EL"],
    ["Proyek 2 Alpha", "P2A"],
    ["2024 Rencana", "R"],
    ["Café Ōtsuka", "CO"],
    ["Satu Dua Tiga Empat Lima Enam Tujuh Delapan Sembilan Sepuluh Sebelas", "SDTELETDSS"],
    ["", ""],
    ["!!!", ""],
  ];
  test.each(table)("%j -> %j", (name, want) => {
    expect(suggestKey(name)).toBe(want);
  });
  test("a suggestion that is long enough always validates", () => {
    for (const name of ["Billing Portal", "Billing", "Proyek 2 Alpha"]) {
      expect(validateKey(suggestKey(name))).toBeNull();
    }
  });
});

describe("validateKey", () => {
  test.each(["BP", "BIL", "A1", "ABCDEFGHI1", "bil"])("accepts %s", (k) => {
    expect(validateKey(k)).toBeNull();
  });
  test.each(["", "A", "1AB", "AB-C", "ABCDEFGHIJK", "A B"])("rejects %j with the server's message", (k) => {
    expect(validateKey(k)).toBe(KEY_ERROR);
  });
  test("message is the server's text", () => {
    expect(KEY_ERROR).toBe("Kode proyek harus 2–10 huruf/angka, diawali huruf");
  });
});

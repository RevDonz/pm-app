import { describe, expect, test } from "vitest";
import { KEY_ERROR, suggestKey, validateKey } from "./projectKey";

describe("suggestKey", () => {
  const table: Array<[string, string]> = [
    ["Billing Portal", "BP"],
    ["Billing", "BILL"],
    ["Billing Portal Baru", "BPB"],
    ["  ERP   lintas ", "EL"],
    ["Proyek 2 Alpha", "P2A"],
    ["2024 Rencana", "RENC"],
    ["3D Printing", "DPRI"],
    ["42", ""],
    ["9 X", ""],
    ["Café Ōtsuka", "CO"],
    ["Satu Dua Tiga Empat Lima Enam Tujuh Delapan Sembilan Sepuluh Sebelas", "SDTELETDSS"],
    ["", ""],
    ["!!!", ""],
  ];
  test.each(table)("%j -> %j", (name, want) => {
    expect(suggestKey(name)).toBe(want);
  });
  test("a suggestion is never invalid: empty, or 2-10 chars starting with a letter", () => {
    for (const name of ["Billing Portal", "Billing", "Proyek 2 Alpha", "3D Printing", "2024 Rencana", "A1", "1A 2B", "9 X"]) {
      const k = suggestKey(name);
      if (k !== "") expect(validateKey(k), name).toBeNull();
    }
    for (const name of ["Billing Portal", "Billing", "Proyek 2 Alpha", "3D Printing", "2024 Rencana"]) {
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

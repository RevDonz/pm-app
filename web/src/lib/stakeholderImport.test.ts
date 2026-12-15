import { expect, test } from "vitest";
import { planImport, readRows } from "./stakeholderImport";

test("columns pasted from a spreadsheet, a CSV with a header and quotes, and Outlook's form", () => {
  expect(readRows("Sari Dewi\tSari@Kantor.id\nbudi@kantor.id\tBudi")).toEqual([
    { line: 1, name: "Sari Dewi", email: "sari@kantor.id" },
    { line: 2, name: "Budi", email: "budi@kantor.id" },
  ]);
  expect(readRows('﻿Nama,Email\r\n"Dewi, S.Kom",dewi@kantor.id\r\n\r\nAni;ani@kantor.id')).toEqual([
    { line: 2, name: "Dewi, S.Kom", email: "dewi@kantor.id" },
    { line: 4, name: "Ani", email: "ani@kantor.id" },
  ]);
  expect(readRows("Rudi Hartono <rudi@kantor.id>")).toEqual([{ line: 1, name: "Rudi Hartono", email: "rudi@kantor.id" }]);
  expect(readRows("tanpa.nama@kantor.id")).toEqual([{ line: 1, name: "", email: "tanpa.nama@kantor.id" }]);
});

test("what will happen: new, already listed (or twice in the text), and lines without a valid email", () => {
  const listed = [{ id: "1", name: "Sari", email: "sari@kantor.id" }];
  const plan = planImport(readRows("Sari,SARI@kantor.id\nBudi,budi@kantor.id\nBudi 2,budi@kantor.id\nRusak,bukan-email"), listed);
  expect(plan.ready.map((r) => r.email)).toEqual(["budi@kantor.id"]);
  expect(plan.existing).toBe(2);
  expect(plan.invalid).toEqual([4]);
});

test("a title after a comma stays in the name; a numbering column does not become it", () => {
  expect(readRows("Dewi Lestari, S.Kom\tdewi@kantor.id")[0].name).toBe("Dewi Lestari, S.Kom");
  expect(readRows("Dewi Lestari, S.Kom;dewi@kantor.id")[0].name).toBe("Dewi Lestari, S.Kom");
  expect(readRows("Dewi Lestari, S.Kom, dewi@kantor.id")[0].name).toBe("Dewi Lestari, S.Kom");
  expect(readRows("1\tSari\tsari@kantor.id\tFinance")[0].name).toBe("Sari");
  expect(readRows("No,Divisi,Nama,Email\n1,Finance,Sari,sari@kantor.id")).toEqual([{ line: 2, name: "Sari", email: "sari@kantor.id" }]);
});

// Importing stakeholders: columns pasted from a spreadsheet, a .csv file, or addresses as a mail program writes them.
// The api checks every row again; this is for the preview.

import { EMAIL } from "./quickadd";
import type { Stakeholder } from "./stakeholders";

export const MAX_IMPORT_ROWS = 1000;

export interface ImportRow {
  /** 1-based line in the text. */
  line: number;
  name: string;
  /** Lowercased; "" when the line has no valid address. */
  email: string;
}

/**
 * The cells of one line, except inside double quotes ("" is a quote). One separator per line: tab if there is one,
 * else ";", else ",", so a comma in a name ("Dewi, S.Kom") stays when the columns are pasted from a spreadsheet.
 */
function cells(line: string): string[] {
  const sep = line.includes("\t") ? "\t" : line.includes(";") ? ";" : ",";
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (line[i + 1] === '"') cell += line[++i];
      else quoted = false;
    } else if (c === '"' && cell.trim() === "") quoted = true;
    else if (c === sep) {
      out.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  out.push(cell.trim());
  return out;
}

const HEADER = /^(nama|name|nama lengkap|email|e-mail|surel)$/i;
const NAME_HEADER = /^(nama|name|nama lengkap)$/i;
const NUMBER = /^\d+[.)]?$/;

/** The name in a line: the "Nama" column when the header says which, else the text before (or after) the address. */
function nameOf(parts: string[], email: string, column: number): string {
  if (column >= 0) return parts[column] ?? "";
  const usable = (p: string) => p !== "" && p !== email && !NUMBER.test(p);
  // All of it before the address: "Dewi Lestari, S.Kom, dewi@…" has the comma inside the name.
  const before = parts.slice(0, Math.max(email ? parts.indexOf(email) : 0, 0)).filter(usable);
  return before.length ? before.join(", ") : (parts.find(usable) ?? "");
}

export function readRows(text: string): ImportRow[] {
  const rows: ImportRow[] = [];
  let column = -1;
  text
    .replace(/^﻿/, "")
    .split(/\r\n?|\n/)
    .forEach((raw, i) => {
      if (raw.trim() === "") return;
      const angle = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(raw);
      const parts = angle ? [angle[1], angle[2].trim()] : cells(raw);
      if (rows.length === 0 && parts.some((p) => HEADER.test(p)) && !parts.some((p) => EMAIL.test(p))) {
        column = parts.findIndex((p) => NAME_HEADER.test(p));
        return;
      }
      const email = parts.find((p) => EMAIL.test(p)) ?? "";
      const name = nameOf(parts, email, angle ? -1 : column);
      rows.push({ line: i + 1, name: name.slice(0, 100), email: email.toLowerCase() });
    });
  return rows;
}

export function planImport(rows: ImportRow[], listed: Stakeholder[]) {
  const seen = new Set(listed.map((s) => s.email.toLowerCase()));
  const ready: ImportRow[] = [];
  const invalid: number[] = [];
  let existing = 0;
  for (const row of rows) {
    if (!row.email) invalid.push(row.line);
    else if (seen.has(row.email)) existing++;
    else {
      seen.add(row.email);
      ready.push(row);
    }
  }
  return { ready, existing, invalid };
}

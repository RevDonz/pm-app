import fs from "node:fs";
import { describe, expect, test } from "vitest";
import { MARK_NAMES, MAX_DEPTH, NODE_NAMES, ruleOf } from "../src/schema.js";

// The other two copies of the schema; in lane Y alone they are not in the tree yet.
// PAGEDOC_GO and PAGE_SCHEMA_TS point the test at another checkout.
const read = (path: string | undefined, fallback: string) => {
  const file = path ?? new URL(fallback, import.meta.url);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};
const go = read(process.env.PAGEDOC_GO, "../../api/internal/richtext/pagedoc.go");
const web = read(process.env.PAGE_SCHEMA_TS, "../../web/src/components/pages/pageSchema.ts");
const sorted = (l: Iterable<string>) => [...l].sort();
const nodes = [...NODE_NAMES, "text"];

describe("the page schema is the same in collab, Go and the web", () => {
  test.skipIf(!go)("Go's pagedoc.go: nodes, which of them hold inline content, marks, depth, object count", () => {
    const map = (name: string) => new Map([...go!.match(new RegExp(`\\b${name}\\s*=\\s*map\\[string\\]bool\\{([^}]*)\\}`))![1]!.matchAll(/"(\w+)":\s*(true|false)/g)].map((m) => [m[1]!, m[2] === "true"]));
    const containers = map("containerNodes");
    expect(sorted([...containers.keys(), ...map("leafNodes").keys()])).toEqual(sorted(nodes));
    for (const [name, inline] of containers) expect(name === "doc" ? "blocks" : ruleOf(name)!.kind === "text", name).toBe(name === "doc" ? "blocks" : inline);
    for (const name of map("leafNodes").keys()) if (name !== "text") expect(ruleOf(name)!.kind, name).toBe("leaf");
    expect(sorted([...map("plainMarks").keys(), "link"])).toEqual(sorted(MARK_NAMES));
    expect(Number(go!.match(/MaxPageDocDepth = (\d+)/)![1])).toBe(MAX_DEPTH);
    expect(Number(go!.match(/maxPageDocNodes = (\d+)/)![1])).toBe(200_000); // gate.test.ts: so many do not fit in 2 MiB
  });

  test.skipIf(!web)("the web's pageSchema.ts: names and attributes", () => {
    const body = web!.slice(web!.indexOf("function shapes("), web!.indexOf("/** The extension with only its SHAPES entry"));
    const entries = [...body.matchAll(/^ {4}(\w+): \{(.*(?:\n {5,}.*|\n {4}\}.*)*)/gm)].map((m) => [m[1]!, m[2]!] as const);
    expect(sorted(entries.map(([n]) => n))).toEqual(sorted([...nodes, ...MARK_NAMES]));
    for (const [name, text] of entries) {
      const at = text.indexOf("attributes: {");
      const attrs = at < 0 ? [] : [...text.slice(at).matchAll(/(?:attributes: \{|^ {8})\s*(\w+): \{/gm)].map((m) => m[1]!);
      const ours = name === "link" ? ["href"] : MARK_NAMES.includes(name) || name === "doc" || name === "text" ? [] : Object.keys(ruleOf(name)!.attrs);
      expect(sorted(new Set(attrs)), name).toEqual(sorted(ours));
    }
    expect(web).toContain("nested: true"); // taskItem: "paragraph block*"
  });
});

// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { normalizePage } from "../src/repair.js";
import { attacks } from "./attacks.js";
import { anything, close, open, outline, settle, type, type Server } from "./editors.js";
import { chars, copyOf, json, misfit, page, random } from "./ydoc.js";

/**
 * Real editors (TipTap with y-tiptap, as in the web) against the gate and the
 * repair. Every run is a seed and can be repeated alone:
 *   EDITOR_FROM=1234 EDITOR_SEEDS=1 npx vitest run test/editors.test.ts
 * More of them: 500 at a time (0.2 s each), because jsdom keeps the memory of closed editors.
 */
const FROM = Number(process.env.EDITOR_FROM ?? 1);
const SEEDS = Number(process.env.EDITOR_SEEDS ?? 60);
const TIMEOUT = 30_000 + SEEDS * 1_000;

const PAGES = [
  "<p>a</p><ul><li>b</li><li>c</li></ul><pre><code>d</code></pre><blockquote><p>e</p></blockquote>",
  "<ol><li>a<ul><li>b</li><li>c</li></ul></li></ol><p>d</p>",
  "<p>a</p>",
  '<blockquote><p>a</p><ul><li>b</li></ul></blockquote><ul data-type="taskList"><li data-type="taskItem"><p>c</p></li></ul>',
];
const letters = () => {
  let n = 0x4e00;
  return () => String.fromCharCode(n++);
};

/** Everybody sees the same page, it fits, and Go's copy opens as it is. */
function check(server: Server, seed: number): void {
  const at = `seed ${seed}`;
  const { doc } = server.room;
  expect(server.faults, at).toEqual([]);
  expect(misfit(doc), at).toBeNull();
  for (const t of server.tabs) {
    expect(t.locked, at).toBe(false);
    expect(chars(t.doc), at).toBe(chars(doc));
    expect(outline(t.editor.state.doc), at).toBe(outline(server.tabs[0]!.editor.state.doc));
  }
  expect(doc.store.pendingStructs, at).toBeNull();
  const reloaded = copyOf(doc);
  expect(normalizePage(reloaded, "load"), at).toEqual({ converted: 0, filled: 0 });
  expect(json(reloaded), at).toEqual(json(doc));
}

describe("real editors", () => {
  test(
    `three people do everything the editor offers, with delays and lost connections: nothing is refused, every page fits (${SEEDS} seeds from ${FROM})`,
    () => {
      let filled = 0;
      for (let seed = FROM; seed < FROM + SEEDS; seed++) {
        const r = random(seed);
        const char = letters();
        const server = open(3, seed, r.pick(PAGES));
        for (let i = 0; i < 70; i++) {
          const tab = r.pick(server.tabs);
          tab.step(r, () => anything(tab, r, char));
        }
        settle(server);
        expect(server.refusals, `seed ${seed}`).toEqual([]);
        check(server, seed);
        filled += server.room.filled;
        close(server);
      }
      if (SEEDS >= 60 && FROM === 1) expect(filled).toBeGreaterThan(0); // the runs do reach what has to be repaired
    },
    TIMEOUT,
  );

  test(
    `two people type while a third sends everything hostile: he is refused, they are not, no page gets stuck and every character is there once (${SEEDS} seeds from ${FROM})`,
    () => {
      const hostile = attacks();
      let sent = 0;
      for (let seed = FROM; seed < FROM + SEEDS; seed++) {
        const r = random(seed * 7_919);
        const char = letters();
        const server = open(2, seed, PAGES[0]!);
        const typed = new Set<string>();
        for (let i = 0; i < 70; i++) {
          if (r.chance(0.1)) {
            const base = copyOf(server.room.doc);
            if ((page(base).get(0) as Y.XmlElement).get(0) instanceof Y.XmlText) {
              const [what, make] = r.pick(hostile);
              const before = Y.encodeStateAsUpdate(server.room.doc);
              sent += 1;
              server.receive(make(base), `evil, ${what}`);
              expect(Y.encodeStateAsUpdate(server.room.doc), `seed ${seed}: ${what}`).toEqual(before);
            }
          }
          const tab = r.pick(server.tabs);
          tab.step(r, () =>
            type(tab, r, () => {
              const c = char();
              typed.add(c);
              return c;
            }),
          );
        }
        settle(server);
        expect(server.refusals.filter((x) => !x.startsWith("evil")), `seed ${seed}`).toEqual([]);
        check(server, seed);
        const text = chars(server.room.doc);
        for (const c of typed) expect(text.split(c).length - 1, `seed ${seed}: ${c}`).toBe(1);
        close(server);
      }
      if (SEEDS >= 60) expect(sent).toBeGreaterThan(SEEDS);
    },
    TIMEOUT,
  );
});

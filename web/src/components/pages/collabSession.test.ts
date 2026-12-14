import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bannerFor, chipFor } from "@/lib/collab";
import { unsentPages } from "@/lib/unsentPages";
import { pageSession, type CollabSession } from "./collabSession";
import { FakeCollab, lines, tokenFor, type } from "./collabTestkit";
import { BUDI, SARI } from "./pageTestkit";

const PAGE = "01937a2c-1b2c-7d3e-8f40-000000000001";
const ME = SARI;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refused = (status: number, code: string, message = "x") => json({ error: { code, message } }, status);

let server: FakeCollab;
let mode: "write" | "read";
let content: unknown;
/** Replaces the api's answer for a path that ends like this. */
let answers: Record<string, () => Response | Promise<Response>>;
let calls: string[];
/** Who the browser's cookie belongs to when a token is asked for. */
let signedIn: string;
/** Who GET /api/me says is signed in; null: nobody (401). */
let meIs: string | null;
let releases: (() => void)[];

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeCollab();
  mode = "write";
  content = null;
  answers = {};
  calls = [];
  signedIn = ME;
  meIs = ME;
  releases = [];
  let n = 0;
  vi.stubGlobal("WebSocket", server.WebSocket);
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url === "/api/me") return Promise.resolve(meIs === null ? refused(401, "unauthenticated") : json({ user: { id: meIs } }));
    const what = url.endsWith("/collab-token") ? "token" : "page";
    calls.push(what);
    const aborted = new Promise<Response>((_, no) => init.signal?.addEventListener("abort", () => no(new DOMException("", "AbortError"))));
    aborted.catch(() => {});
    if (answers[what]) return Promise.race([answers[what](), aborted]);
    return Promise.resolve(what === "token" ? json({ token: tokenFor(signedIn, ++n), expires_at: "", url: "/collab", document: `page:${PAGE}`, mode }) : json({ page: { id: PAGE }, content, mode }));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const r of releases) r();
  unsentPages.dropAll();
  server.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function open(onUnsent = () => {}): CollabSession & { away: () => void } {
  const s = pageSession(PAGE, ME);
  const away = s.retain({ onUnsent });
  releases.push(away);
  return Object.assign(s, { away });
}
async function connected() {
  const s = open();
  await later(50);
  expect(s.getSnapshot().input.inSync).toBe(true);
  return s;
}
/** What the caret extension does: the name on the caret. */
const showMe = (s: CollabSession) => s.getSnapshot().provider!.setAwarenessField("user", { id: ME, name: "Sari", color: "#047857" });
const input = (s: CollabSession) => s.getSnapshot().input;
const chip = (s: CollabSession) => chipFor(input(s))?.text ?? null;
const banner = (s: CollabSession) => bannerFor(input(s))?.kind ?? null;
/** Would the browser ask before this tab closes? */
const asksOnClose = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
const count = (what: string) => calls.filter((c) => c === what).length;

describe("opening", () => {
  test("token, socket, sync: the page is there; nothing is written and no change is claimed", async () => {
    type(server.doc, "halo");
    const before = server.text();
    const s = open();
    expect(s.getSnapshot().provider).toBeNull();
    expect(input(s)).toMatchObject({ opened: true, syncedOnce: false, inSync: false });
    await later(50);
    expect(server.sockets.map((x) => x.url)).toEqual(["ws://localhost:3000/collab"]);
    expect(server.tokens).toEqual([tokenFor(ME, 1)]);
    expect(calls).toEqual(["token"]);
    expect(lines(s.doc)).toEqual(["halo"]);
    expect(input(s)).toMatchObject({ syncedOnce: true, inSync: true, unsynced: false, mode: "write" });
    expect(chip(s)).toBe("Tersimpan");
    expect(asksOnClose()).toBe(false);
    await later(30_000);
    expect(server.text()).toBe(before);
    expect(server.sockets).toHaveLength(1);
  });

  test("collab unreachable: 'Menyambungkan…' after 3 s, then the page as soon as the server is back", async () => {
    server.down = true;
    const s = open();
    await later(2_900);
    expect(chip(s)).toBeNull();
    await later(200);
    expect(chip(s)).toBe("Menyambungkan… Isi ditampilkan hanya baca sampai tersambung.");
    type(server.doc, "halo");
    server.down = false;
    await later(4_100);
    expect(lines(s.doc)).toEqual(["halo"]);
    expect(chip(s)).toBe("Tersimpan");
  });

  test("503 collab_disabled: no provider, no socket, no second question", async () => {
    answers.token = () => refused(503, "collab_disabled");
    const s = open();
    await later(60_000);
    expect(s.getSnapshot().provider).toBeNull();
    expect(chip(s)).toBe("Mode baca: edit bersama sedang tidak tersedia.");
    expect(server.sockets).toEqual([]);
    expect(calls).toEqual(["token"]);
  });

  test("a token request that fails, or never answers, is made again", async () => {
    let n = 0;
    answers.token = () => {
      n++;
      if (n === 1) return refused(500, "internal");
      if (n === 2) return new Promise<Response>(() => {});
      delete answers.token;
      return json({ token: tokenFor(ME), expires_at: "", url: "/collab", document: `page:${PAGE}`, mode });
    };
    const s = open();
    await later(1_000);
    expect(n).toBe(2);
    await later(12_000);
    expect(input(s).inSync).toBe(true);
  });

  test("collab-token 404: the page is gone", async () => {
    answers.token = () => refused(404, "page_not_found");
    const s = open();
    await later(10_000);
    expect(s.getSnapshot().ended).toEqual({ kind: "gone" });
    expect(calls).toEqual(["token"]);
  });
});

describe("what counts as saved", () => {
  test("typing: 'Menyimpan…' until collab says saved; closing the tab asks only in between", async () => {
    const s = await connected();
    type(s.doc, "satu");
    expect(chip(s)).toBe("Menyimpan…");
    expect(asksOnClose()).toBe(true);
    await later(400);
    expect(lines(server.doc)).toEqual(["satu"]);
    expect(chip(s)).toBe("Menyimpan…"); // the server has it, but did not store it yet
    server.save();
    await later(10);
    expect(chip(s)).toBe("Tersimpan");
    expect(asksOnClose()).toBe(false);
  });

  test("a saved message for older text does not cover what was typed since", async () => {
    const s = await connected();
    type(s.doc, "satu");
    await later(400);
    type(s.doc, "dua"); // still in the 200 ms batch
    server.save();
    await later(10);
    expect(chip(s)).toBe("Menyimpan…");
    await later(400);
    server.save();
    await later(10);
    expect(chip(s)).toBe("Tersimpan");
  });

  test("a colleague's text is not our change", async () => {
    const s = await connected();
    await connectedColleague("dari Budi");
    expect(lines(s.doc)).toEqual(["dari Budi"]);
    expect(input(s).unsynced).toBe(false);
    expect(asksOnClose()).toBe(false);
  });

  test("typed while the connection is made: nothing lost, nothing called saved", async () => {
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    const s = await connected();
    answers.token = async () => {
      await held;
      return json({ token: tokenFor(ME, 9), expires_at: "", url: "/collab", document: `page:${PAGE}`, mode });
    };
    server.closeAll();
    for (let i = 0; i < 60; i++) {
      type(s.doc, `a${i}`);
      await later(100);
    }
    // The socket is open and waits for the token: nothing may go out before it (collab allows 8 messages).
    expect(server.open).toHaveLength(1);
    expect(server.open[0].received).toEqual([]);
    server.step2After = 20; // the server has asked, its own text is still on the way
    free();
    for (let i = 0; i < 200; i++) {
      type(s.doc, `b${i}`);
      await later(1); // also between the steps of the handshake
    }
    await later(500);
    expect(lines(server.doc)).toEqual(lines(s.doc));
    expect(lines(server.doc)).toHaveLength(260);
    expect(chip(s)).toBe("Menyimpan…");
    server.save();
    await later(10);
    expect(chip(s)).toBe("Tersimpan");
  });

  test("stored while we were away: no 'saved' comes any more, so the stored page is compared", async () => {
    const s = await connected();
    type(s.doc, "satu");
    await later(400); // collab has it …
    server.closeAll();
    server.save(); // … and stores it while nobody is connected
    await later(1_000);
    expect(input(s).inSync).toBe(true);
    expect(chip(s)).toBe("Menyimpan…");
    content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "sat" }] }] };
    await later(15_000);
    expect(count("page")).toBe(1);
    expect(chip(s)).toBe("Menyimpan…"); // the stored text is older
    content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "satu" }] }] };
    await later(60_000);
    expect(chip(s)).toBe("Tersimpan");
    const asked = count("page");
    await later(120_000);
    expect(count("page")).toBe(asked);
  });

  test("save_failing and save_rejected stay until a save covers everything", async () => {
    const s = await connected();
    type(s.doc, "satu");
    await later(300);
    server.broadcast({ type: "save_failing" });
    await later(10);
    expect(banner(s)).toBe("failing");
    server.broadcast({ type: "save_rejected" });
    await later(10);
    expect(banner(s)).toBe("rejected");
    server.save();
    await later(10);
    expect(banner(s)).toBeNull();
    expect(chip(s)).toBe("Tersimpan");
  });

  /** Budi opens the page with a provider of his own and types. */
  async function connectedColleague(text: string) {
    const budi = pageSession(PAGE, ME, { alone: true });
    releases.push(budi.retain({ onUnsent: () => {} }));
    await later(50);
    type(budi.doc, text);
    await later(300);
    server.save();
    await later(10);
  }
});

describe("losing the connection", () => {
  test("typed while disconnected: kept, warned about after 30 s, and there once after the reconnect", async () => {
    type(server.doc, "awal");
    const s = await connected();
    server.down = true;
    server.closeAll();
    expect(chip(s)).toBe("Menyambung ulang… Perubahan Anda aman di tab ini.");
    for (let i = 0; i < 20; i++) type(s.doc, `luring ${i}`);
    expect(asksOnClose()).toBe(true);
    await later(31_000);
    expect(chip(s)).toBe("Belum tersambung. Perubahan Anda belum tersimpan; jangan tutup tab ini.");
    server.down = false;
    await later(4_200);
    expect(lines(server.doc)).toEqual(["awal", ...Array.from({ length: 20 }, (_, i) => `luring ${i}`)]);
    expect(chip(s)).toBe("Menyimpan…");
    // One handshake, not the batches of those 30 s one by one (collab allows 30 messages a second).
    expect(server.sockets.at(-1)!.received.length).toBeLessThan(6);
    server.save();
    await later(10);
    expect(chip(s)).toBe("Tersimpan");
    expect(asksOnClose()).toBe(false);
  });

  test("every connect shows a new token", async () => {
    const s = await connected();
    for (let i = 0; i < 4; i++) {
      server.closeAll(4401);
      await later(5_000);
      expect(input(s).inSync).toBe(true);
    }
    expect(server.tokens).toEqual([1, 2, 3, 4, 5].map((n) => tokenFor(ME, n)));
  });

  test("a token that does not come leaves nothing behind for the next socket", async () => {
    const s = await connected();
    answers.token = () => {
      delete answers.token;
      return refused(500, "internal");
    };
    server.closeAll();
    await later(5_000);
    expect(input(s).inSync).toBe(true);
    expect(server.sockets).toHaveLength(3);
    expect(server.sockets[1].received).toEqual([]);
    expect(server.sockets[2].received.filter((t) => t === 0)).toHaveLength(2); // our question and our answer, once
    expect(s.getSnapshot().provider!.unsyncedChanges).toBe(0);
  });

  test("waits 500 ms, doubling to 4 s; starts over only after a connection that lasted", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1); // no jitter
    const s = await connected();
    const gaps = async (n: number) => {
      const at: number[] = [];
      let last = server.sockets.length;
      const from = Date.now();
      while (at.length < n) {
        await later(50);
        if (server.sockets.length > last) {
          last = server.sockets.length;
          at.push(Date.now() - from);
        }
      }
      return at.map((t, i) => t - (at[i - 1] ?? 0));
    };
    server.refuse = 4503; // accepts every socket and refuses it at once
    server.closeAll();
    const waits = await gaps(6);
    for (const [i, want] of [500, 1_000, 2_000, 4_000, 4_000, 4_000].entries()) expect(Math.abs(waits[i] - want), `wait ${i}: ${waits[i]}`).toBeLessThanOrEqual(100);
    expect(chip(s)).toBe("Server sedang sibuk. Mencoba lagi…");
    server.refuse = null;
    await later(5_000);
    expect(input(s).inSync).toBe(true);
    server.closeAll(); // it did not last: still the long wait
    expect((await gaps(1))[0]).toBeGreaterThan(3_000);
    await later(15_000);
    server.closeAll();
    expect((await gaps(1))[0]).toBeLessThanOrEqual(600);
  });

  test("a socket that is dead without knowing it: typing finds out, and the text arrives", async () => {
    const s = await connected();
    server.deaf = true;
    type(s.doc, "satu");
    await later(5_000);
    server.deaf = false;
    expect(server.sockets).toHaveLength(1);
    await later(8_000);
    expect(server.sockets).toHaveLength(2);
    expect(lines(server.doc)).toEqual(["satu"]);
    expect(input(s).inSync).toBe(true);
  });

  test("a handshake that stops halfway is given up", async () => {
    server.deaf = true;
    const s = open();
    await later(5_000);
    server.deaf = false;
    await later(15_000);
    expect(input(s).inSync).toBe(true);
  });

  test("back online, or the laptop wakes up: connects at once, not after the wait", async () => {
    const s = await connected();
    server.down = true;
    server.closeAll();
    await later(20_000);
    server.down = false;
    window.dispatchEvent(new Event("online"));
    await later(50);
    expect(input(s).inSync).toBe(true);

    // Asleep: no timer ran and the socket is gone, though nobody told this tab.
    server.deaf = true;
    vi.setSystemTime(Date.now() + 3_600_000);
    server.deaf = false;
    const before = server.sockets.length;
    document.dispatchEvent(new Event("visibilitychange"));
    await later(50);
    expect(server.sockets.length).toBe(before + 1);
    expect(input(s).inSync).toBe(true);
  });

  test("back from the back/forward cache: connected and on the page again", async () => {
    const s = await connected();
    showMe(s);
    await later(300);
    window.dispatchEvent(new Event("pagehide"));
    server.closeAll();
    await later(5);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await later(300);
    expect(input(s).inSync).toBe(true);
    expect(server.sockets).toHaveLength(2);
    expect([...server.awareness.states.values()]).toEqual([{ user: { id: ME, name: "Sari", color: "#047857" } }]);
  });

  test("coming back to the tab after a moment keeps the connection", async () => {
    await connected();
    await later(5_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await later(1_000);
    expect(server.sockets).toHaveLength(1);
  });

  test("offline is said at once", async () => {
    const s = await connected();
    const on = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    expect(chip(s)).toBe("Anda sedang offline. Jangan tutup tab ini sampai tersimpan.");
    on.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await later(50);
    expect(chip(s)).toBe("Tersimpan");
  });

  test("the CLOSE message of a server that stops, then its close: one reconnect", async () => {
    const s = await connected();
    server.sockets[0].sendClose("Server closed the connection");
    setTimeout(() => server.sockets[0].serverClose(1001, ""), 5);
    await later(700);
    expect(server.sockets).toHaveLength(2);
    expect(input(s).inSync).toBe(true);
  });
});

describe("refusals", () => {
  test("collab-token 401 stops reconnecting and shows the session-ended chip", async () => {
    const s = await connected();
    type(s.doc, "belum tersimpan");
    answers.token = () => refused(401, "unauthenticated");
    server.closeAll(4403);
    answers.page = () => refused(401, "unauthenticated");
    await later(60_000);
    expect(chip(s)).toBe("Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.");
    expect(lines(s.doc)).toEqual(["belum tersimpan"]);
    expect(asksOnClose()).toBe(true);
    const n = calls.length;
    await later(60_000);
    expect(calls).toHaveLength(n);
    expect(server.open).toEqual([]);
  });

  test("the same when only the token request says it", async () => {
    const s = await connected();
    answers.token = () => refused(401, "unauthenticated");
    server.closeAll();
    await later(60_000);
    expect(input(s).sessionEnded).toBe(true);
    expect(count("token")).toBe(2);
  });

  test("close 1009: its own banner, the text stays, and no reconnect sends the same message again", async () => {
    server.maxMessage = 5_000;
    const s = await connected();
    type(s.doc, "x".repeat(6_000));
    await later(300);
    expect(banner(s)).toBe("too-large");
    expect(chip(s)).toBeNull();
    expect(lines(s.doc)).toEqual(["x".repeat(6_000)]);
    expect(asksOnClose()).toBe(true);
    await later(120_000);
    window.dispatchEvent(new Event("online"));
    await later(10_000);
    expect(server.sockets).toHaveLength(1);
  });

  test("close reason schema (a newer tab after a rollback): stops, keeps the text", async () => {
    const s = await connected();
    type(s.doc, "baru");
    server.closeAll(4400, "schema");
    await later(120_000);
    expect(banner(s)).toBe("schema");
    expect(lines(s.doc)).toEqual(["baru"]);
    expect(asksOnClose()).toBe(true);
    expect(server.sockets).toHaveLength(1);
  });

  test.each([
    ["a close", () => server.closeAll(4400, "refused")],
    [
      "the CLOSE message first",
      () => {
        server.sockets[0].sendClose("refused");
        setTimeout(() => server.sockets[0].serverClose(4400, "refused"), 5);
      },
    ],
  ])("the server refuses this tab's change (%s): no reconnect sends it again, the text stays, its banner says so", async (_how, refuse) => {
    const s = await connected();
    server.deaf = true; // the change is not taken
    type(s.doc, "ditolak");
    await later(300);
    refuse();
    await later(100);
    window.dispatchEvent(new Event("online"));
    await later(120_000);
    expect(server.sockets).toHaveLength(1);
    expect(server.open).toEqual([]);
    expect(banner(s)).toBe("refused");
    expect(chip(s)).toBeNull();
    expect(lines(s.doc)).toEqual(["ditolak"]);
    expect(asksOnClose()).toBe(true);
  });

  test("refused after the page was left: told that it cannot be stored, and opening it again shows the text", async () => {
    const x = screen();
    await later(50);
    server.deaf = true;
    type(x.s.doc, "ditolak");
    x.leave();
    server.closeAll(4400, "refused");
    await later(5_000);
    expect(x.unsent.mock.calls).toEqual([[true]]);
    const again = open();
    expect(again.doc).toBe(x.s.doc);
    expect(banner(again)).toBe("refused");
  });

  test("close 4406 schema: stops", async () => {
    const s = await connected();
    server.closeAll(4406, "schema");
    await later(120_000);
    expect(banner(s)).toBe("schema");
    expect(server.sockets).toHaveLength(1);
  });

  test("close 4409 resync: connects again, which sends everything", async () => {
    const s = await connected();
    server.deaf = true;
    type(s.doc, "belum sampai");
    await later(300);
    server.closeAll(4409, "resync");
    server.deaf = false;
    await later(2_000);
    expect(server.sockets).toHaveLength(2);
    expect(lines(server.doc)).toEqual(["belum sampai"]);
    expect(banner(s)).toBeNull();
  });

  test("4403 then GET 404: access revoked; the reason and the close of one refusal are one question", async () => {
    const s = await connected();
    answers.page = () => refused(404, "page_not_found");
    server.refuse = 4403;
    server.closeAll();
    await later(20_000);
    expect(s.getSnapshot().ended).toEqual({ kind: "revoked" });
    expect(count("page")).toBe(1);
    expect(server.sockets).toHaveLength(2);
  });

  test("4403 then GET 200 mode read: reconnects read-only", async () => {
    const s = await connected();
    mode = "read";
    server.readOnly = true;
    server.closeAll(4403);
    await later(1_500);
    expect(input(s)).toMatchObject({ mode: "read", inSync: true });
    expect(chip(s)).toBe("Hanya baca");
    expect(count("page")).toBe(1);
    expect(s.getSnapshot().ended).toBeNull();
  });

  test("typed just before the project was archived: no alarm when collab has it, an alarm when it never got it", async () => {
    const s = await connected();
    type(s.doc, "terkirim");
    await later(300);
    mode = "read";
    server.readOnly = true;
    server.closeAll(4403);
    await later(5_000);
    expect(input(s).mode).toBe("read");
    expect(banner(s)).toBeNull(); // collab is storing it
    server.save();
    await later(10);
    expect(asksOnClose()).toBe(false);

    s.away();
    server.readOnly = false;
    mode = "write";
    const t = await connected();
    server.deaf = true;
    type(t.doc, "tidak terkirim");
    mode = "read";
    server.closeAll(4403);
    server.deaf = false;
    server.readOnly = true;
    await later(5_000);
    expect(banner(t)).toBe("rejected");
    expect(asksOnClose()).toBe(true);
  });

  test("4403 again and again although GET says write: the wait grows", async () => {
    await connected();
    // The wait is jittered (0.75–1×): pinned to the middle, or a run of short draws makes 12 sockets of a growing wait.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    server.refuse = 4403;
    server.closeAll();
    await later(30_000);
    expect(server.sockets.length).toBeLessThan(12);
    expect(count("page")).toBe(server.sockets.length - 1);
  });

  test("4403 and no answer to the GET: asks again, does not give up", async () => {
    const s = await connected();
    answers.page = () => refused(502, "x");
    server.closeAll(4403);
    await later(3_000);
    expect(count("page")).toBeGreaterThan(1);
    delete answers.page;
    await later(10_000);
    expect(input(s).inSync).toBe(true);
  });

  test("4404 then 404: the page is gone", async () => {
    const s = await connected();
    answers.page = () => refused(404, "page_not_found");
    server.closeAll(4404);
    await later(5_000);
    expect(s.getSnapshot().ended).toEqual({ kind: "gone" });
  });

  test("4410: deleted, by whom; it does not connect again and the text stays", async () => {
    const s = await connected();
    type(s.doc, "ketikan");
    server.closeAll(4410, BUDI);
    expect(s.getSnapshot().ended).toEqual({ kind: "deleted", actorUserId: BUDI });
    await later(60_000);
    expect(server.sockets).toHaveLength(1);
    expect(lines(s.doc)).toEqual(["ketikan"]);
  });

  test("the event of the delete may come after the refusal: it knows better", async () => {
    const s = await connected();
    answers.page = () => refused(404, "page_not_found");
    server.closeAll(4403);
    await later(5_000);
    expect(s.getSnapshot().ended).toEqual({ kind: "revoked" });
    s.pageDeleted(BUDI);
    expect(s.getSnapshot().ended).toEqual({ kind: "deleted", actorUserId: BUDI });
    s.accessLost();
    expect(s.getSnapshot().ended?.kind).toBe("deleted");
  });

  test("page_busy: reconnects shortly, which sends the change again", async () => {
    const s = await connected();
    server.refuseUpdates = "page_busy";
    type(s.doc, "satu");
    await later(300);
    expect(chip(s)).toBe("Server sedang sibuk. Mencoba lagi…");
    server.refuseUpdates = null;
    await later(2_000);
    expect(lines(server.doc)).toEqual(["satu"]);
    expect(chip(s)).toBe("Menyimpan…");
  });

  test("page_full: the banner; the text stays; a saved message of older text does not take it away", async () => {
    const s = await connected();
    type(s.doc, "satu");
    await later(300);
    server.refuseUpdates = "page_full";
    type(s.doc, "dua");
    await later(300);
    server.save();
    await later(60_000);
    expect(banner(s)).toBe("full");
    expect(chip(s)).toBeNull();
    expect(asksOnClose()).toBe(true);
    expect(server.sockets).toHaveLength(1); // no loop
  });
});

describe("leaving the page", () => {
  test("nothing unsent: the socket closes, the listeners go, and nothing is asked any more", async () => {
    const listening = new Set<string>();
    for (const t of [window, document]) {
      const [add, remove] = [t.addEventListener.bind(t), t.removeEventListener.bind(t)];
      vi.spyOn(t, "addEventListener").mockImplementation((type: string, ...rest: unknown[]) => (listening.add(type), (add as (...a: unknown[]) => void)(type, ...rest)));
      vi.spyOn(t, "removeEventListener").mockImplementation((type: string, ...rest: unknown[]) => (listening.delete(type), (remove as (...a: unknown[]) => void)(type, ...rest)));
    }
    const s = await connected();
    showMe(s);
    type(s.doc, "a");
    await later(300);
    server.save();
    await later(10);
    expect([...listening].sort()).toEqual(["offline", "online", "pagehide", "pageshow", "visibilitychange"]);
    expect(server.awareness.states.size).toBe(1);
    s.away();
    expect([...listening]).toEqual([]);
    await later(10);
    expect(server.open).toEqual([]);
    expect(server.awareness.states.size).toBe(0);
    const n = calls.length;
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    await later(120_000);
    expect(calls).toHaveLength(n);
    expect(server.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1); // the testkit's own
  });

  test("while the token is on its way: no socket opens afterwards", async () => {
    let free!: (r: Response) => void;
    answers.token = () => new Promise<Response>((r) => (free = r));
    const s = open();
    await later(10);
    s.away();
    free(json({ token: tokenFor(ME), expires_at: "", url: "/collab", document: `page:${PAGE}`, mode }));
    await later(60_000);
    expect(server.sockets).toEqual([]);
    expect(calls).toEqual(["token"]);
  });

  test("a letter typed just before leaving still arrives; then the connection ends", async () => {
    const unsent = vi.fn();
    const s = open(unsent);
    await later(50);
    type(s.doc, "terakhir");
    s.away();
    await later(50);
    expect(lines(server.doc)).toEqual(["terakhir"]);
    server.save();
    await later(50);
    expect(server.open).toEqual([]);
    expect(asksOnClose()).toBe(false);
    await later(10_000);
    expect(unsent).not.toHaveBeenCalled();
  });

  test("with text that never reached collab: the tab keeps it, says so, sends it when it can, and then lets go", async () => {
    const unsent = vi.fn();
    const s = open(unsent);
    await later(50);
    showMe(s);
    server.down = true;
    server.closeAll();
    type(s.doc, "luring");
    s.away();
    expect(asksOnClose()).toBe(true);
    await later(5_000);
    expect(unsent).toHaveBeenCalledTimes(1);
    server.down = false;
    await later(5_000);
    expect(lines(server.doc)).toEqual(["luring"]);
    server.save();
    await later(50);
    expect(asksOnClose()).toBe(false);
    expect(server.open).toEqual([]);
    expect(server.awareness.states.size).toBe(0); // nobody saw them on the page meanwhile
  });

  test("coming back before it was sent: the same text is there, offline too", async () => {
    const s = await connected();
    server.down = true;
    server.closeAll();
    type(s.doc, "luring");
    s.away();
    await later(8_000);
    const again = open();
    showMe(again);
    expect(lines(again.doc)).toEqual(["luring"]);
    expect(input(again)).toMatchObject({ syncedOnce: true, unsynced: true });
    server.down = false;
    await later(5_000);
    expect(lines(server.doc)).toEqual(["luring"]);
    expect(server.awareness.states.size).toBe(1);
  });

  test("coming back after it was sent: a new document from the server", async () => {
    const s = await connected();
    s.away();
    type(server.doc, "baru");
    const again = await connected();
    expect(again.doc).not.toBe(s.doc);
    expect(lines(again.doc)).toEqual(["baru"]);
  });

  test("the session ended with unsent text: after signing in again in this tab it is sent; another user never sees it", async () => {
    const s = await connected();
    answers.token = () => refused(401, "unauthenticated");
    server.closeAll();
    type(s.doc, "rahasia");
    await later(1_000);
    expect(input(s).sessionEnded).toBe(true);
    s.away();
    delete answers.token;
    const again = await (async () => {
      const x = open();
      await later(50);
      return x;
    })();
    expect(lines(server.doc)).toEqual(["rahasia"]);
    expect(input(again).sessionEnded).toBe(false);

    server.down = true;
    server.closeAll();
    type(again.doc, "lagi");
    again.away();
    const other = pageSession(PAGE, BUDI);
    expect(lines(other.doc)).toEqual([]);
    expect(asksOnClose()).toBe(false); // Sari's text went with her
  });

  test("development mounts everything twice: one connection is left", async () => {
    const s = pageSession(PAGE, ME);
    s.retain({ onUnsent: () => {} })();
    releases.push(s.retain({ onUnsent: () => {} }));
    await later(50);
    expect(server.open).toHaveLength(1);
    expect(input(s).inSync).toBe(true);
    type(s.doc, "satu");
    showMe(s);
    await later(300);
    expect(lines(server.doc)).toEqual(["satu"]);
    expect(server.awareness.states.size).toBe(1);
  });
});

describe("another person signs in from another browser tab: the cookie is theirs, the unsent text is not", () => {
  /** Sari's page, cut off from collab, with a line that only this tab has. */
  async function cutOff(onUnsent = () => {}) {
    const s = open(onUnsent);
    await later(50);
    server.down = true;
    server.closeAll();
    type(s.doc, "rahasia");
    return s;
  }
  async function back() {
    server.down = false;
    await later(60_000);
  }
  /** Not sent, not even offered to collab, and nothing more is asked in the other person's name. */
  async function keptBack(s: CollabSession) {
    expect(server.text()).toBe("");
    expect(server.tokens).toEqual([tokenFor(ME, 1)]);
    expect(server.open).toEqual([]);
    expect(input(s).sessionEnded).toBe(true);
    expect(lines(s.doc)).toEqual(["rahasia"]);
    const n = calls.length;
    window.dispatchEvent(new Event("online"));
    await later(60_000);
    expect(calls).toHaveLength(n);
  }

  test("while the page is open: collab comes back, and nothing is sent on their token", async () => {
    const s = await cutOff();
    signedIn = BUDI;
    await back();
    await keptBack(s);
    expect(chip(s)).toBe("Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.");
    expect(asksOnClose()).toBe(true);
  });

  test("after the page was left: the kept text is not sent either", async () => {
    const s = await cutOff();
    s.away();
    signedIn = BUDI;
    await back();
    await keptBack(s);
  });

  test("after the owner's own logout: opening the page again sends nothing; the owner's next sign-in does", async () => {
    const s = await cutOff();
    answers.token = () => refused(401, "unauthenticated");
    await back();
    expect(input(s).sessionEnded).toBe(true);
    s.away(); // the connection is gone: the next one is made from the start
    delete answers.token;
    signedIn = BUDI;
    const again = open();
    expect(again.doc).toBe(s.doc);
    await later(60_000);
    expect(server.text()).toBe("");
    expect(server.sockets.filter((x) => x.authed && x.received.includes(0))).toHaveLength(1); // the first, before the text
    expect(input(again).sessionEnded).toBe(true);
    expect(again.getSnapshot().provider).toBeNull();

    again.away();
    signedIn = ME;
    open();
    await later(50);
    expect(lines(server.doc)).toEqual(["rahasia"]);
  });

  test("a token whose owner cannot be read is nobody's", async () => {
    answers.token = () => json({ token: "bukan-token", expires_at: "", url: "/collab", document: `page:${PAGE}`, mode });
    const s = open();
    await later(60_000);
    expect(server.sockets).toEqual([]);
    expect(input(s).sessionEnded).toBe(true);
  });
});

/** A screen that hears what becomes of the text it left behind. */
function screen() {
  const unsent = vi.fn<(stuck: boolean) => void>();
  const dismiss = vi.fn();
  const lost = vi.fn(() => dismiss);
  const s = pageSession(PAGE, ME);
  const leave = s.retain({ onUnsent: unsent, onLost: lost });
  releases.push(leave);
  return { s, leave, unsent, lost, dismiss };
}
const held = (s: CollabSession) => unsentPages.get(PAGE, ME) === s;

describe("left behind: collab has the text, the server has not stored it", () => {
  async function leftUnsaved() {
    const x = screen();
    await later(50);
    type(x.s.doc, "belum disimpan");
    await later(500);
    expect(x.s.getSnapshot().provider!.unsyncedChanges).toBe(0);
    x.leave();
    return x;
  }

  test("the tab keeps it until it is stored, without a word about a save that just takes its time", async () => {
    const { s, unsent, lost } = await leftUnsaved();
    await later(8_000);
    expect(held(s)).toBe(true);
    expect(asksOnClose()).toBe(true);
    expect(unsent).not.toHaveBeenCalled();
    server.save();
    await later(50);
    expect(held(s)).toBe(false);
    expect(asksOnClose()).toBe(false);
    expect(server.open).toEqual([]);
    expect(lost).not.toHaveBeenCalled();
  });

  test("no 'saved' from collab: the stored page itself lets it go", async () => {
    const { s } = await leftUnsaved();
    content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "belum disimpan" }] }] };
    await later(20_000);
    expect(held(s)).toBe(false);
    expect(asksOnClose()).toBe(false);
    expect(server.open).toEqual([]);
  });

  test.each([
    ["save_failing", false],
    ["save_rejected", true],
  ])("%s after leaving: the person is told, and opening it again does not say 'Tersimpan'", async (said, stuck) => {
    const { s, unsent } = await leftUnsaved();
    await later(3_000);
    server.broadcast({ type: said });
    await later(50);
    expect(unsent.mock.calls).toEqual([[stuck]]);
    const again = open();
    expect(again.doc).toBe(s.doc);
    expect(chip(again)).not.toBe("Tersimpan");
    expect(banner(again)).not.toBeNull();
  });
});

describe("left behind: a session that ends with text nobody stored", () => {
  async function leftOffline() {
    const x = screen();
    await later(50);
    server.down = true;
    server.closeAll();
    type(x.s.doc, "luring");
    x.leave();
    await later(5_000);
    return x;
  }
  async function back() {
    server.down = false;
    await later(10_000);
  }
  async function toldAndKept(x: Awaited<ReturnType<typeof leftOffline>>) {
    expect(x.lost).toHaveBeenCalledTimes(1);
    expect(asksOnClose()).toBe(true);
    expect(lines(x.s.doc)).toEqual(["luring"]);
    expect(await x.s.ownerHere()).toBe(true);
    x.s.copied();
    expect(asksOnClose()).toBe(false);
  }

  test("deleted by a colleague meanwhile: told, kept until copied, and the page is not opened on the old copy", async () => {
    const x = await leftOffline();
    server.refuse = 4410;
    await back();
    expect(pageSession(PAGE, ME)).not.toBe(x.s);
    await toldAndKept(x);
  });

  test("access taken away meanwhile (4403, then 404): the same", async () => {
    const x = await leftOffline();
    server.refuse = 4403;
    answers.page = () => refused(404, "page_not_found");
    await back();
    expect(x.s.getSnapshot().ended).toEqual({ kind: "revoked" });
    await toldAndKept(x);
  });

  test("the session ends as the page is left: told at once, kept, and sent after signing in again", async () => {
    const x = screen();
    await later(50);
    server.down = true;
    server.closeAll();
    type(x.s.doc, "luring");
    answers.token = () => refused(401, "unauthenticated");
    server.down = false;
    await later(1_000);
    x.leave();
    await later(50);
    expect(x.lost).toHaveBeenCalledTimes(1);
    expect(asksOnClose()).toBe(true);
    x.s.copied(); // it can still be stored: a copy does not end that
    expect(asksOnClose()).toBe(true);
    delete answers.token;
    const again = open();
    expect(again.doc).toBe(x.s.doc);
    expect(x.dismiss).toHaveBeenCalled(); // on the screen again
    await later(100);
    expect(lines(server.doc)).toEqual(["luring"]);
  });

  test("the session ends after the page was left: told", async () => {
    const x = await leftOffline();
    answers.token = () => refused(401, "unauthenticated");
    await back();
    expect(x.lost).toHaveBeenCalledTimes(1);
  });

  test("only for its owner: not once someone else is signed in, and gone with logging out", async () => {
    const x = await leftOffline();
    server.refuse = 4410;
    await back();
    meIs = BUDI;
    expect(await x.s.ownerHere()).toBe(false);
    meIs = null; // nobody signed in: whoever is here is still the one who typed it
    expect(await x.s.ownerHere()).toBe(true);
    unsentPages.dropAll();
    expect(x.dismiss).toHaveBeenCalled();
    expect(asksOnClose()).toBe(false);
    meIs = ME;
    expect(await x.s.ownerHere()).toBe(false);
  });

  test("another person's page session drops it too", async () => {
    const x = await leftOffline();
    server.refuse = 4410;
    await back();
    pageSession(PAGE, BUDI);
    expect(x.dismiss).toHaveBeenCalled();
    expect(await x.s.ownerHere()).toBe(false);
    expect(asksOnClose()).toBe(false);
  });
});

test("listeners hear of a change of state, not of every letter", async () => {
  const s = await connected();
  const heard = vi.fn();
  s.subscribe(heard);
  for (let i = 0; i < 50; i++) {
    type(s.doc, "x");
    await later(30);
  }
  expect(heard).toHaveBeenCalledTimes(1); // saved → saving
});

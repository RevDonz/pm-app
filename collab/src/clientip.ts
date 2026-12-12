import type http from "node:http";
import { isIPv4, isIPv6 } from "node:net";

/** A parsed IP address: 4 or 16 bytes. IPv4-mapped IPv6 addresses are unmapped to IPv4. */
type Addr = Uint8Array;

/** One CIDR range from TRUSTED_PROXIES. */
export class Cidr {
  private constructor(
    private readonly network: Addr,
    readonly bits: number,
    private readonly text: string,
  ) {}

  /** Parses "a.b.c.d/n" or "x::y/n"; throws on anything else. */
  static parse(raw: string): Cidr {
    const s = raw.trim();
    const slash = s.indexOf("/");
    if (slash < 0) throw new Error(`invalid CIDR "${s}"`);
    const ipText = s.slice(0, slash);
    const bitsText = s.slice(slash + 1);
    // The network address keeps its family as written (like Go's netip.ParsePrefix).
    const ip = parseAddr(ipText, false);
    if (!ip || !/^\d{1,3}$/.test(bitsText)) throw new Error(`invalid CIDR "${s}"`);
    const bits = Number(bitsText);
    if (bits > ip.length * 8) throw new Error(`invalid CIDR "${s}"`);
    return new Cidr(ip, bits, `${formatAddr(ip)}/${bits}`);
  }

  contains(a: Addr): boolean {
    if (a.length !== this.network.length) return false;
    let left = this.bits;
    for (let i = 0; left > 0; i++, left -= 8) {
      const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
      if ((a[i]! & mask) !== (this.network[i]! & mask)) return false;
    }
    return true;
  }

  toString(): string {
    return this.text;
  }
}

/** Parses a comma-separated CIDR list (empty entries ignored); throws on an invalid entry. */
export function parseCidrs(list: string): Cidr[] {
  return list
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => Cidr.parse(p));
}

/**
 * The caller's IP (plan ruling P14, like the api's httpx.ClientIP): when the socket
 * peer is a trusted proxy, the right-most X-Forwarded-For entry that is not itself
 * trusted; otherwise, or when every entry is trusted, the socket address. From an
 * untrusted peer the header is ignored entirely; an unparsable entry is never
 * trusted past (the socket address is returned). "" when the socket has no address.
 */
export function clientIp(req: http.IncomingMessage, trusted: Cidr[]): string {
  const raw = req.socket.remoteAddress;
  if (!raw) return "";
  const peer = parseAddr(raw, true);
  if (!peer) return raw;
  const isTrusted = (a: Addr) => trusted.some((c) => c.contains(a));
  if (!isTrusted(peer)) return formatAddr(peer);

  const header = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(header) ? header.join(",") : (header ?? "")).split(",");
  for (let i = hops.length - 1; i >= 0; i--) {
    const a = parseAddr(hops[i]!.trim(), true);
    if (!a) break; // no header, or an unparsable hop: never trusted past
    if (!isTrusted(a)) return formatAddr(a);
  }
  return formatAddr(peer);
}

/**
 * True for an unspecified ("any") address in any spelling: 0.0.0.0, ::,
 * 0:0:0:0:0:0:0:0, ::ffff:0.0.0.0 … (false for anything that is not an IP).
 */
export function isUnspecifiedIp(text: string): boolean {
  const a = parseAddr(text, true);
  return a !== null && a.every((b) => b === 0);
}

/**
 * The key for per-IP limits: the IPv4 address itself, or the IPv6 /64 (one host
 * usually owns a whole /64, so per-address limits would be trivial to evade).
 */
export function rateKey(ip: string): string {
  const a = parseAddr(ip, true);
  if (!a) return ip;
  if (a.length === 4) return formatAddr(a);
  const prefix = new Uint8Array(16);
  prefix.set(a.subarray(0, 8));
  return `${formatAddr(prefix)}/64`;
}

/** Parses an IPv4 or IPv6 literal (zone stripped). With `unmap`, ::ffff:a.b.c.d becomes IPv4. */
function parseAddr(text: string, unmap: boolean): Addr | null {
  const s = text.includes("%") ? text.slice(0, text.indexOf("%")) : text;
  if (isIPv4(s)) return Uint8Array.from(s.split(".").map(Number));
  if (!isIPv6(s)) return null;
  const out = new Uint8Array(16);
  let head = s;
  let tail4: number[] = [];
  const lastColon = s.lastIndexOf(":");
  if (s.slice(lastColon + 1).includes(".")) {
    tail4 = s.slice(lastColon + 1).split(".").map(Number);
    head = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const [left, right] = head.includes("::") ? head.split("::") : [head, undefined];
  const groups = (p: string | undefined) => (p ? p.split(":").map((g) => parseInt(g, 16)) : []);
  const l = groups(left);
  const r = groups(right);
  const words = right === undefined ? l : [...l, ...new Array<number>(8 - l.length - r.length).fill(0), ...r];
  words.forEach((w, i) => {
    out[i * 2] = w >> 8;
    out[i * 2 + 1] = w & 0xff;
  });
  if (tail4.length === 4) out.set(tail4, 12);
  if (unmap && out.subarray(0, 10).every((b) => b === 0) && out[10] === 0xff && out[11] === 0xff) {
    return out.slice(12);
  }
  return out;
}

/** Dotted IPv4, or RFC 5952 IPv6 (lowercase, longest zero run of ≥ 2 groups as "::"). */
function formatAddr(a: Addr): string {
  if (a.length === 4) return a.join(".");
  const words: number[] = [];
  for (let i = 0; i < 16; i += 2) words.push((a[i]! << 8) | a[i + 1]!);
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (words[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = (ws: number[]) => ws.map((w) => w.toString(16)).join(":");
  if (bestStart < 0) return hex(words);
  return `${hex(words.slice(0, bestStart))}::${hex(words.slice(bestStart + bestLen))}`;
}

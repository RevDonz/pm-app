import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

// A webhook receiver on loopback for the E2E specs. The api of `make e2e` runs with WEBHOOK_TEST_LOOPBACK=1,
// which allows http:// there and nowhere else.

export interface Received {
  headers: IncomingHttpHeaders;
  /** The raw body: what the signature covers. */
  body: string;
  /** The status it was answered with. */
  status: number;
}

/** Answers the scripted statuses in order, then 200, and records every request. */
export async function startReceiver(script: number[] = []): Promise<{ url: string; requests: () => Received[]; close(): Promise<void> }> {
  const seen: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const status = script[seen.length] ?? 200;
      seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), status });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    requests: () => [...seen],
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** The v1 signatures of a request that `secret` made, and how many there are in all. */
export function signatures(r: Received, secret: string): { valid: number; total: number } {
  const header = String(r.headers["x-pm-signature"] ?? "");
  const t = /(?:^|,)t=(\d+)/.exec(header)?.[1] ?? "";
  const all = [...header.matchAll(/(?:^|,)v1=([0-9a-f]{64})/g)].map((m) => Buffer.from(m[1], "hex"));
  const want = createHmac("sha256", secret).update(`${t}.${r.body}`).digest();
  return { valid: all.filter((v) => timingSafeEqual(v, want)).length, total: all.length };
}

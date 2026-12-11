import { pathToFileURL } from "node:url";
import { HttpApiClient } from "./api.js";
import { ConfigError, loadConfig } from "./config.js";
import { log } from "./log.js";
import { SHUTDOWN_FLUSH_MS, createCollab, type Collab } from "./server.js";

export { SHUTDOWN_FLUSH_MS };

export type SignalHost = {
  on(signal: "SIGTERM" | "SIGINT", fn: () => void): unknown;
  exit(code: number): void;
  /** Defaults to SHUTDOWN_FLUSH_MS (20 s; compose gives 30 s before SIGKILL). */
  flushTimeoutMs?: number;
};

/**
 * SIGTERM/SIGINT: stop accepting, close the connections, store every dirty page
 * without debounce while waiting at most 20 s for Go, then exit 0. A second
 * signal does not start a second shutdown.
 */
export function handleSignals(collab: Collab, host: SignalHost): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("collab stopping", { signal });
    collab.shutdown(host.flushTimeoutMs ?? SHUTDOWN_FLUSH_MS).then(
      () => host.exit(0),
      (err: unknown) => {
        log.error("collab shutdown failed", { error: err instanceof Error ? err : String(err) });
        host.exit(0);
      },
    );
  };
  host.on("SIGTERM", () => stop("SIGTERM"));
  host.on("SIGINT", () => stop("SIGINT"));
}

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      // Problems name variables only, never a secret value.
      log.error("collab refuses to start", { problems: e.problems.join("; ") });
      process.exit(1);
    }
    throw e;
  }
  const collab = createCollab(cfg, { api: new HttpApiClient(cfg.apiInternalUrl, cfg.collabToApiSecret) });
  handleSignals(collab, { on: (sig, fn) => process.on(sig, fn), exit: (code) => process.exit(code) });
  await collab.listen();
}

// Run only as the entry point (`node dist/index.js`), not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    log.error("collab failed to start", { error: err instanceof Error ? err : String(err) });
    process.exit(1);
  });
}

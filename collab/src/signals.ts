import { log } from "./log.js";
import { SHUTDOWN_FLUSH_MS, type Collab } from "./server.js";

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

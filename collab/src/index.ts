import type { ApiClient } from "./api.js";
import { ConfigError, loadConfig } from "./config.js";
import { log } from "./log.js";
import { createCollab } from "./server.js";

// The HTTP client to the api's internal listener arrives in T15 (HttpApiClient);
// until then every call fails, so no document can be loaded or stored.
const pendingApi: ApiClient = {
  load: () => Promise.reject(new Error("api client not wired yet")),
  store: () => Promise.reject(new Error("api client not wired yet")),
  check: () => Promise.reject(new Error("api client not wired yet")),
};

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

  const collab = createCollab(cfg, { api: pendingApi });
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("collab stopping", { signal });
    collab.shutdown().then(
      () => process.exit(0),
      (err: unknown) => {
        log.error("collab shutdown failed", { error: err instanceof Error ? err : String(err) });
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  await collab.listen();
}

main().catch((err: unknown) => {
  log.error("collab failed to start", { error: err instanceof Error ? err : String(err) });
  process.exit(1);
});

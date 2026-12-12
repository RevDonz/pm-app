// The process entry point (`node dist/index.js`): it always starts the server.
// Everything testable lives in other modules (signals.ts, server.ts, …), so
// nothing imports this file and no "am I the entry point" guard is needed.
import { HttpApiClient } from "./api.js";
import { ConfigError, loadConfig } from "./config.js";
import { log } from "./log.js";
import { createCollab } from "./server.js";
import { handleSignals } from "./signals.js";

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

main().catch((err: unknown) => {
  log.error("collab failed to start", { error: err instanceof Error ? err : String(err) });
  process.exit(1);
});

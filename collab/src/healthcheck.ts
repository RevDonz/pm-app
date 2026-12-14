// Container health check (`node dist/healthcheck.js`): exits 0 when the internal
// listener answers 200 on /healthz, else 1. It never calls the api.
import { isIP } from "node:net";
import { probeHealth } from "./internal.js";

const bind = process.env.INTERNAL_BIND || "127.0.0.1";
const port = process.env.INTERNAL_PORT || "1235";
const host = isIP(bind) === 6 ? `[${bind}]` : bind;

probeHealth(`http://${host}:${port}/healthz`).then(
  (ok) => process.exit(ok ? 0 : 1),
  () => process.exit(1),
);

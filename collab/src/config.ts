import { isIP } from "node:net";
import { isUnspecifiedIp, parseCidrs, type Cidr } from "./clientip.js";

const PLACEHOLDER_PREFIX = "ganti-";
const MIN_SECRET_BYTES = 32;
const DEFAULT_TRUSTED_PROXIES = "127.0.0.1/32,::1/128,172.16.0.0/12";

export type Config = {
  /** WebSocket port (behind Caddy `/collab`). */
  port: number;
  /** Address of the WebSocket listener (`BIND`, default 127.0.0.1). */
  bind: string;
  /** Internal control port (Go → collab, /healthz). */
  internalPort: number;
  /** Address of the internal listener; never a wildcard (G85). */
  internalBind: string;
  /** The api's internal listener, without a trailing slash. */
  apiInternalUrl: string;
  /** The app origin as a browser serialises `Origin`; the upgrade must match it exactly. */
  baseUrl: string;
  trustedProxies: Cidr[];
  /** Verifies collab tokens issued by Go. */
  collabTokenSecret: Buffer;
  /** collab → Go bearer. */
  collabToApiSecret: Buffer;
  /** Go → collab bearer. */
  apiToCollabSecret: Buffer;
};

/** Refusal to start; `problems` names each bad variable and never contains a secret value. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid collab configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

const SECRETS = ["COLLAB_TOKEN_SECRET", "COLLAB_TO_API_SECRET", "API_TO_COLLAB_SECRET"] as const;

/** Reads the collab configuration from the environment; throws ConfigError listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  const port = parsePort(env, "PORT", 1234, problems);
  const internalPort = parsePort(env, "INTERNAL_PORT", 1235, problems);

  if (port === internalPort) problems.push("PORT and INTERNAL_PORT must be different");

  // The WebSocket listener: loopback unless told otherwise. A wildcard is only
  // allowed in production, where the container's networks are internal (G85).
  const bind = parseBind(env.BIND, "BIND", "127.0.0.1", env.NODE_ENV === "production", problems);
  // The internal (Go → collab) listener: never a wildcard, in any environment.
  const internalBind = parseBind(env.INTERNAL_BIND, "INTERNAL_BIND", "127.0.0.1", false, problems);
  // Outside loopback the two listeners must sit on different addresses (networks):
  // the internal one must never be reachable where the WebSocket port is (AppSec L3).
  if (bind === internalBind && !isLoopbackIp(bind)) {
    problems.push("INTERNAL_BIND must differ from BIND (except on loopback)");
  }

  const apiInternalUrl = parseOrigin(env.API_INTERNAL_URL, "API_INTERNAL_URL", problems);
  const baseUrl = parseOrigin(env.BASE_URL, "BASE_URL", problems);

  let trustedProxies: Cidr[] = [];
  try {
    trustedProxies = parseCidrs(env.TRUSTED_PROXIES || DEFAULT_TRUSTED_PROXIES);
  } catch (e) {
    problems.push(`TRUSTED_PROXIES: ${(e as Error).message}`);
  }

  const secrets = SECRETS.map((name) => {
    const value = env[name] ?? "";
    if (value === "") {
      problems.push(`${name} is required`);
    } else if (value.startsWith(PLACEHOLDER_PREFIX)) {
      problems.push(`${name} is still the .env.example placeholder (ganti-...): set a real secret`);
    } else if (Buffer.byteLength(value, "utf8") < MIN_SECRET_BYTES) {
      problems.push(`${name} must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    return { name, value };
  });
  for (let i = 0; i < secrets.length; i++) {
    for (let j = i + 1; j < secrets.length; j++) {
      const a = secrets[i]!;
      const b = secrets[j]!;
      if (a.value !== "" && a.value === b.value) problems.push(`${a.name} and ${b.name} must be different`);
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);
  const [token, toApi, toCollab] = secrets.map((s) => Buffer.from(s.value, "utf8"));
  return {
    port,
    bind,
    internalPort,
    internalBind,
    apiInternalUrl,
    baseUrl,
    trustedProxies,
    collabTokenSecret: token!,
    collabToApiSecret: toApi!,
    apiToCollabSecret: toCollab!,
  };
}

function isLoopbackIp(ip: string): boolean {
  return ip.startsWith("127.") || ip === "::1";
}

function parseBind(
  raw: string | undefined,
  name: string,
  def: string,
  allowWildcard: boolean,
  problems: string[],
): string {
  const ip = (raw ?? "").trim() || def;
  if (!isIP(ip)) {
    problems.push(`${name} must be an IP address (no brackets, no port)`);
  } else if (isUnspecifiedIp(ip) && !allowWildcard) {
    problems.push(
      name === "BIND"
        ? "BIND must not be a wildcard address unless NODE_ENV=production"
        : `${name} must not be a wildcard address`,
    );
  }
  return ip;
}

function parsePort(env: NodeJS.ProcessEnv, name: string, def: number, problems: string[]): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  const n = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= 65535)) {
    problems.push(`${name} must be a port number 1-65535`);
    return def;
  }
  return n;
}

/**
 * An http(s) origin, normalised as a browser serialises `Origin` (like the api's
 * normalizeBaseURL): lowercase scheme and host, no default port, no trailing slash.
 * A path, query, fragment or user info is refused.
 */
function parseOrigin(raw: string | undefined, name: string, problems: string[]): string {
  const s = (raw ?? "").trim();
  if (s === "") {
    problems.push(`${name} is required`);
    return "";
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    problems.push(`${name} is not a valid URL`);
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    problems.push(`${name} must start with http:// or https://`);
    return "";
  }
  if (u.username !== "" || u.password !== "") {
    problems.push(`${name} must not contain user info`);
    return "";
  }
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "" || s.includes("#") || s.includes("?")) {
    problems.push(`${name} must be scheme://host[:port] without a path, query or fragment`);
    return "";
  }
  // URL already lowercases scheme and host and drops the default port.
  return u.origin;
}

/**
 * JSON-lines logging. Logs never contain a token, document content, document
 * state or a URL with a query (§5.6.7): the forbidden field names are refused by
 * the type at the call site, and the runtime drops them again (any letter case)
 * and cuts the query off every URL-like string value.
 */

type ForbiddenKey = "token" | "content" | "state" | "url";
const FORBIDDEN = new Set<string>(["token", "content", "state", "url"]);

/** `fields` with any forbidden key typed `never`, so `{ token: x }` does not compile. */
export type SafeFields<F> = { [K in keyof F]: K extends ForbiddenKey ? never : F[K] };

type Level = "info" | "warn" | "error";
export type LogSink = (line: string) => void;

const stdoutSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};
let sink: LogSink = stdoutSink;

/** Replaces the sink (tests); returns the previous one. */
export function setLogSink(next: LogSink): LogSink {
  const prev = sink;
  sink = next;
  return prev;
}

function write(level: Level, msg: string, fields?: Record<string, unknown>): void {
  const line: Record<string, unknown> = { time: new Date().toISOString(), level, msg: scrub(msg) };
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (FORBIDDEN.has(k.toLowerCase()) || k in line) continue;
      line[k] = safeValue(v);
    }
  }
  let text: string;
  try {
    text = JSON.stringify(line);
  } catch {
    text = JSON.stringify({ time: line.time, level, msg: line.msg, note: "fields not serialisable" });
  }
  try {
    sink(text);
  } catch {
    // Logging never takes the process down.
  }
}

function safeValue(v: unknown): unknown {
  if (typeof v === "string") return scrub(v);
  if (v instanceof Error) return { name: v.name, message: scrub(v.message) };
  if (typeof v === "bigint") return v.toString();
  if (v === null || typeof v === "number" || typeof v === "boolean" || v === undefined) return v;
  // Nested objects could carry anything (a request, a document); log only their kind.
  return Array.isArray(v) ? `[array ${v.length}]` : `[${typeof v}]`;
}

/** Cuts the query and fragment off anything that looks like a URL or a path. */
function scrub(s: string): string {
  return s.replace(/((?:[a-z][a-z0-9+.-]*:\/\/|\/)[^\s?#"]*)[?#][^\s"]*/gi, "$1");
}

export const log = {
  info<F extends Record<string, unknown>>(msg: string, fields?: SafeFields<F>): void {
    write("info", msg, fields);
  },
  warn<F extends Record<string, unknown>>(msg: string, fields?: SafeFields<F>): void {
    write("warn", msg, fields);
  },
  error<F extends Record<string, unknown>>(msg: string, fields?: SafeFields<F>): void {
    write("error", msg, fields);
  },
};

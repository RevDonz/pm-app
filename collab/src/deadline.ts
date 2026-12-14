import vm from "node:vm";

const KEY = Symbol.for("pm-app.collab.job");
const slot = globalThis as unknown as Record<symbol, (() => unknown) | undefined>;
const script = new vm.Script(`globalThis[Symbol.for("pm-app.collab.job")]()`);

/**
 * Runs `job` and stops it after `ms`, even in the middle of a loop, which nothing
 * in JavaScript itself can do. Some updates of a few KB keep Yjs busy for minutes
 * (every new node walks past all its neighbours), and meanwhile every page stands
 * still. What the job was changing is left half done: the caller throws it away.
 * Starting the watch costs about 0.4 ms.
 */
export function withDeadline<T>(ms: number, job: () => T): T {
  slot[KEY] = job;
  try {
    return script.runInThisContext({ timeout: ms }) as T;
  } finally {
    slot[KEY] = undefined;
  }
}

export function ranOut(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}

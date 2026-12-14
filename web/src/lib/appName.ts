// The name people see. The server's APP_NAME (the same variable the api's emails use) wins; see app/layout.tsx.

export const DEFAULT_APP_NAME = "Flow";

/** Server only: reads the environment at request time. */
export function appName(): string {
  return process.env.APP_NAME?.trim() || DEFAULT_APP_NAME;
}

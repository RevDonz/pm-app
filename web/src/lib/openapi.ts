// Reads the OpenAPI 3.0 document of GET /api/openapi.json for the page /docs/api (spec §5.11). Pure; only what
// that document uses is understood: local $ref, allOf/anyOf, nullable, and the x-pm-scope / x-pm-errors extensions.

export interface Schema {
  $ref?: string;
  type?: string;
  format?: string;
  description?: string;
  nullable?: boolean;
  enum?: unknown[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  allOf?: Schema[];
  anyOf?: Schema[];
  additionalProperties?: boolean | Schema;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  example?: unknown;
}

export interface Param {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: Schema;
}

type Content = Record<string, { schema?: Schema }>;

export interface RawOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Param[];
  requestBody?: { required?: boolean; content?: Content };
  responses?: Record<string, { description?: string; content?: Content }>;
  "x-pm-scope"?: Scope;
  "x-pm-errors"?: string[];
}

export interface ApiDoc {
  openapi: string;
  info: { title: string; version: string; description?: string };
  tags?: { name: string; description?: string }[];
  paths: Record<string, Record<string, RawOperation>>;
  components?: { schemas?: Record<string, Schema> };
}

export type Scope = "read" | "write";

export interface ResponseInfo {
  status: string;
  description: string;
  contentType: string | null;
  schema: Schema | null;
}

export interface Operation {
  /** The anchor of the operation on the page: "get-api-items-id". */
  id: string;
  /** Upper case. */
  method: string;
  path: string;
  tag: string;
  summary: string;
  description: string;
  scope: Scope;
  params: Param[];
  requestSchema: Schema | null;
  /** A minimal request body for the curl example; null without a body. */
  requestExample: unknown;
  responses: ResponseInfo[];
  errors: string[];
}

const METHODS = ["get", "post", "put", "patch", "delete"];

export const operationId = (method: string, path: string) =>
  `${method}-${path}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+$/, "");

/** "Item" of "#/components/schemas/Item". */
export const refName = (ref: string) => ref.slice(ref.lastIndexOf("/") + 1);

function lookup(doc: ApiDoc, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let at: unknown = doc;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** The schema a $ref ends at, following refs to refs; undefined when it leads nowhere or back to itself. */
export function resolveRef(doc: ApiDoc, ref: string): Schema | undefined {
  const seen = new Set<string>();
  let next: string | undefined = ref;
  let found: Schema | undefined;
  while (next !== undefined) {
    if (seen.has(next)) return undefined;
    seen.add(next);
    found = lookup(doc, next) as Schema | undefined;
    next = found?.$ref;
  }
  return found;
}

export interface Property {
  name: string;
  required: boolean;
  schema: Schema;
}

export interface SchemaView {
  /** In words: "string (uuid)", "daftar Item", "object". */
  type: string;
  /** The component it names (itself or its list element), to stop a tree at a repeat. */
  ref: string | null;
  nullable: boolean;
  description: string;
  /** Constraints: the choices, the bounds. */
  notes: string[];
  /** What unfolds: the fields of an object (or of a list's elements), or the variants of an anyOf. */
  children: Property[];
}

/** One level of a schema as the page shows it; the levels below are described when they are unfolded. */
export function describeSchema(doc: ApiDoc, schema: Schema, seen: Set<Schema> = new Set()): SchemaView {
  if (seen.has(schema)) return { type: "object", ref: null, nullable: false, description: "", notes: [], children: [] };
  seen.add(schema);

  if (schema.$ref) {
    const name = refName(schema.$ref);
    const target = resolveRef(doc, schema.$ref);
    if (!target) return { type: name, ref: name, nullable: !!schema.nullable, description: "", notes: [], children: [] };
    const view = describeSchema(doc, target, seen);
    return { ...view, type: view.type === "object" ? name : view.type, ref: name, nullable: view.nullable || !!schema.nullable };
  }

  if (schema.allOf) {
    const parts = schema.allOf.map((s) => describeSchema(doc, s, seen));
    const only = parts.length === 1 ? parts[0] : null;
    return {
      type: only?.type ?? "object",
      ref: only?.ref ?? null,
      nullable: !!schema.nullable || parts.some((p) => p.nullable),
      description: schema.description ?? only?.description ?? "",
      notes: parts.flatMap((p) => p.notes),
      children: parts.flatMap((p) => p.children),
    };
  }

  const view: SchemaView = {
    type: schema.type ?? "object",
    ref: null,
    nullable: !!schema.nullable,
    description: schema.description ?? "",
    notes: [],
    children: [],
  };

  if (schema.anyOf) {
    const names = schema.anyOf.map((s, i) => (s.$ref ? refName(s.$ref) : `pilihan ${i + 1}`));
    view.type = `salah satu dari ${names.join(", ")}`;
    view.children = schema.anyOf.map((s, i) => ({ name: names[i], required: false, schema: s }));
    return view;
  }

  if (schema.type === "array" && schema.items) {
    const el = describeSchema(doc, schema.items, seen);
    view.type = `daftar ${el.type}`;
    view.ref = el.ref;
    view.notes = el.notes;
    view.description ||= el.ref ? "" : el.description;
    view.children = el.children;
    return view;
  }

  if (schema.format) view.type = `${view.type} (${schema.format})`;
  if (schema.enum) view.notes.push(`Pilihan: ${schema.enum.join(", ")}`);
  if (schema.minimum !== undefined) view.notes.push(`Minimal ${schema.minimum}`);
  if (schema.maximum !== undefined) view.notes.push(`Maksimal ${schema.maximum}`);
  if (schema.maxLength !== undefined) view.notes.push(`Maksimal ${schema.maxLength} karakter`);
  if (schema.additionalProperties === false) view.notes.push("Field lain ditolak");
  const required = new Set(schema.required);
  view.children = Object.entries(schema.properties ?? {}).map(([name, s]) => ({ name, required: required.has(name), schema: s }));
  return view;
}

const emptyDoc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Halo" }] }] };

function sample(doc: ApiDoc, name: string, schema: Schema): unknown {
  const s = schema.$ref ? (resolveRef(doc, schema.$ref) ?? {}) : schema;
  if (s.enum) return s.enum[0];
  if (s.description?.includes("ProseMirror")) return emptyDoc;
  switch (s.type) {
    case "string":
      return s.format === "date" ? "2026-01-31" : `<${name}>`;
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    default:
      return {};
  }
}

/** The required fields only; a body without any gets its title, or its first field. */
function exampleBody(doc: ApiDoc, schema: Schema): unknown {
  const view = describeSchema(doc, schema);
  let fields = view.children.filter((c) => c.required);
  if (fields.length === 0) fields = [view.children.find((c) => c.name === "title") ?? view.children[0]].filter((c) => c !== undefined);
  return Object.fromEntries(fields.map((c) => [c.name, sample(doc, c.name, c.schema)]));
}

function toOperation(doc: ApiDoc, method: string, path: string, raw: RawOperation): Operation {
  const body = raw.requestBody?.content?.["application/json"]?.schema ?? null;
  return {
    id: operationId(method, path),
    method: method.toUpperCase(),
    path,
    tag: raw.tags?.[0] ?? "Lainnya",
    summary: raw.summary ?? path,
    description: raw.description ?? "",
    scope: raw["x-pm-scope"] ?? "read",
    params: raw.parameters ?? [],
    requestSchema: body,
    requestExample: body ? exampleBody(doc, body) : null,
    responses: Object.entries(raw.responses ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([status, r]) => {
        const [contentType, content] = Object.entries(r.content ?? {})[0] ?? [null, undefined];
        return { status, description: r.description ?? "", contentType, schema: content?.schema ?? null };
      }),
    errors: raw["x-pm-errors"] ?? [],
  };
}

/** Every path+method once, under its (first) tag, the tags in the document's order. */
export function operationsByTag(doc: ApiDoc): Map<string, Operation[]> {
  const out = new Map<string, Operation[]>((doc.tags ?? []).map((t) => [t.name, []]));
  for (const path of Object.keys(doc.paths).sort()) {
    for (const method of METHODS) {
      const raw = doc.paths[path][method];
      if (!raw) continue;
      const op = toOperation(doc, method, path, raw);
      const list = out.get(op.tag);
      if (list) list.push(op);
      else out.set(op.tag, [op]);
    }
  }
  for (const [tag, list] of out) if (list.length === 0) out.delete(tag);
  return out;
}

/** An error response's sentence and codes: the document writes "… Kode: a, b." */
export function errorRow(r: Pick<ResponseInfo, "description">): { text: string; codes: string[] } {
  const m = /^([\s\S]*?)\s*Kode:\s*([a-z0-9_, ]+)\.?\s*$/.exec(r.description);
  return m ? { text: m[1], codes: m[2].split(",").map((c) => c.trim()) } : { text: r.description, codes: [] };
}

export const isBinary = (r: ResponseInfo) => r.schema?.format === "binary";

/** A shell command that calls the operation, with placeholders: never a real token or id. */
export function curlExample(op: Operation, origin: string): string {
  const query = op.params
    .filter((p) => p.in === "query" && p.required)
    .map((p) => `${p.name}=<${p.name}>`)
    .join("&");
  const url = `${origin}${op.path.replace(/\{([^}]+)\}/g, "<$1>")}${query ? `?${query}` : ""}`;
  const download = op.responses.some(isBinary) ? " -OJ" : "";
  const lines = [`curl${download}${op.method === "GET" ? "" : ` -X ${op.method}`} "${url}"`, `-H "Authorization: Bearer pm_…"`];
  if (op.requestExample !== null) {
    lines.push(`-H "Content-Type: application/json"`, `-d '${JSON.stringify(op.requestExample).replaceAll("'", "'\\''")}'`);
  }
  return lines.join(" \\\n  ");
}

import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { curlExample, describeSchema, errorRow, operationsByTag, resolveRef, type ApiDoc } from "./openapi";

// The document the api serves, as it is in the repo.
const real = JSON.parse(readFileSync(path.resolve(__dirname, "../../../api/internal/openapi/openapi.json"), "utf8")) as ApiDoc;
const ops = [...operationsByTag(real).values()].flat();
const op = (method: string, p: string) => ops.find((o) => o.method === method && o.path === p)!;

test("operationsByTag lists every path+method of the document once", () => {
  const expected = Object.entries(real.paths).flatMap(([p, item]) => Object.keys(item).map((m) => `${m.toUpperCase()} ${p}`));
  expect(ops.map((o) => `${o.method} ${o.path}`).sort()).toEqual(expected.sort());
  expect(new Set(ops.map((o) => o.id)).size).toBe(ops.length);
  // The tags keep the document's order; one without operations (Webhook) has no group.
  const tags = [...operationsByTag(real).keys()];
  expect(tags).toEqual(real.tags!.map((t) => t.name).filter((t) => t !== "Webhook"));
  expect(op("PATCH", "/api/items/{id}")).toMatchObject({ id: "patch-api-items-id", tag: "Task", scope: "write" });
  expect(op("PATCH", "/api/items/{id}").errors).toContain("use_move");
});

test("every error code of an operation is under one of its statuses", () => {
  for (const o of ops) {
    const listed = o.responses.filter((r) => r.status >= "400").flatMap((r) => errorRow(r).codes);
    expect([...new Set(listed)].sort(), o.id).toEqual([...o.errors].sort());
  }
});

test("errorRow leaves a description without codes as it is", () => {
  expect(errorRow({ description: "Sibuk. Kode: a_b, c." })).toEqual({ text: "Sibuk.", codes: ["a_b", "c"] });
  expect(errorRow({ description: "Sibuk." })).toEqual({ text: "Sibuk.", codes: [] });
});

test("resolveRef follows nested $ref and stops on a cycle", () => {
  const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
  const doc: ApiDoc = {
    openapi: "3.0.3",
    info: { title: "t", version: "1" },
    paths: {},
    components: { schemas: { A: ref("B"), B: ref("C"), C: { type: "string" }, X: ref("Y"), Y: ref("X"), Tree: { type: "object", properties: { child: ref("Tree") } } } },
  };
  expect(resolveRef(doc, "#/components/schemas/A")).toEqual({ type: "string" });
  expect(resolveRef(doc, "#/components/schemas/X")).toBeUndefined();
  expect(resolveRef(doc, "#/components/schemas/Nope")).toBeUndefined();
  expect(resolveRef(doc, "#/components/schemas/constructor")).toBeUndefined();
  expect(describeSchema(doc, ref("X")).children).toEqual([]);
  // A schema inside itself is described one level at a time, naming itself so the tree can stop.
  const tree = describeSchema(doc, ref("Tree"));
  expect(describeSchema(doc, tree.children[0].schema).ref).toBe("Tree");
});

test("describeSchema reads allOf with nullable, lists and anyOf", () => {
  const item = describeSchema(real, { $ref: "#/components/schemas/Item" });
  const bug = describeSchema(real, item.children.find((c) => c.name === "bug")!.schema);
  expect(bug).toMatchObject({ type: "Bug", nullable: true });
  expect(bug.children.map((c) => c.name)).toContain("severity");
  const detail = describeSchema(real, { $ref: "#/components/schemas/ItemDetail" });
  expect(describeSchema(real, detail.children.find((c) => c.name === "comments")!.schema)).toMatchObject({ type: "daftar Comment", ref: "Comment" });
  const patched = describeSchema(real, op("PATCH", "/api/items/{id}").responses[0].schema!);
  expect(patched.type).toBe("salah satu dari Item, ItemFull");
  expect(patched.children.map((c) => c.name)).toEqual(["Item", "ItemFull"]);
});

test("curlExample uses the origin and the literal placeholder pm_…", () => {
  for (const o of ops) {
    const curl = curlExample(o, "https://pm.example");
    expect(curl).toContain('-H "Authorization: Bearer pm_…"');
    expect(curl).toContain("https://pm.example/api/");
    expect(curl).not.toMatch(/pm_[A-Za-z0-9]|[{]id[}]/);
  }
  expect(curlExample(op("GET", "/api/projects"), "http://x")).toBe('curl "http://x/api/projects" \\\n  -H "Authorization: Bearer pm_…"');
  expect(curlExample(op("GET", "/api/items/lookup"), "http://x")).toContain('"http://x/api/items/lookup?key=<key>"');
  expect(curlExample(op("GET", "/api/attachments/{id}"), "http://x")).toMatch(/^curl -OJ "http:\/\/x\/api\/attachments\/<id>"/);
  expect(curlExample(op("DELETE", "/api/relations/{id}"), "http://x")).toContain("curl -X DELETE ");
  expect(curlExample(op("POST", "/api/projects/{id}/items"), "http://x")).toContain(`-d '{"title":"<title>"}'`);
  expect(curlExample(op("PATCH", "/api/items/{id}"), "http://x")).toContain(`-d '{"title":"<title>"}'`);
  expect(curlExample(op("POST", "/api/items/{id}/relations"), "http://x")).toContain(`-d '{"item_id":"<item_id>","kind":"blocks"}'`);
  expect(curlExample(op("POST", "/api/items/{id}/comments"), "http://x")).toContain('"body":{"type":"doc"');
});

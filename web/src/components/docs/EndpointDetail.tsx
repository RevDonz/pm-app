import { curlExample, errorRow, isBinary, type ApiDoc, type Operation, type Param } from "@/lib/openapi";
import { CodeBlock } from "./CodeBlock";
import { MethodBadge } from "./EndpointList";
import { SchemaTree } from "./SchemaTree";

const WHERE: Record<string, string> = { path: "di path", query: "query", header: "header" };

function paramType(p: Param): string {
  const s = p.schema;
  if (!s) return "string";
  return s.format ? `${s.type} (${s.format})` : (s.type ?? "string");
}

/** Everything about one operation. `level`: the heading level of its sections. */
export function EndpointDetail({ doc, op, origin, level }: { doc: ApiDoc; op: Operation; origin: string; level: 3 | 4 }) {
  const H = `h${level}` as const;
  const ok = op.responses.filter((r) => r.status < "400");
  const errors = op.responses.filter((r) => r.status >= "400");
  const heading = "text-base font-semibold";
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-2">
        <p className="flex flex-wrap items-center gap-2">
          <MethodBadge method={op.method} />
          <code className="font-mono break-all">{op.path}</code>
        </p>
        <p className="text-sm text-muted">Akses token: {op.scope === "write" ? "Baca dan tulis" : "Baca saja atau Baca dan tulis"}</p>
        {op.description && <p className="max-w-3xl">{op.description}</p>}
      </div>

      {op.params.length > 0 && (
        <section className="flex flex-col gap-2">
          <H className={heading}>Parameter</H>
          <ul className="flex flex-col divide-y divide-border">
            {op.params.map((p) => (
              <li key={`${p.in}-${p.name}`} className="flex flex-col gap-0.5 py-1.5">
                <p className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-mono text-sm font-semibold break-all">{p.name}</span>
                  <span className="font-mono text-xs text-muted">{paramType(p)}</span>
                  <span className="text-xs text-muted">{WHERE[p.in] ?? p.in}</span>
                  {p.required && <span className="text-xs font-semibold text-accent-text">wajib</span>}
                </p>
                {p.description && <p className="text-sm text-muted">{p.description}</p>}
                {p.schema?.enum && <p className="text-sm text-muted">Pilihan: {p.schema.enum.join(", ")}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {op.requestSchema && (
        <section className="flex flex-col gap-2">
          <H className={heading}>Body permintaan</H>
          <SchemaTree doc={doc} schema={op.requestSchema} requiredText="wajib" />
        </section>
      )}

      <section className="flex flex-col gap-2">
        <H className={heading}>Contoh</H>
        <CodeBlock code={curlExample(op, origin)} label="Contoh curl" />
      </section>

      <section className="flex flex-col gap-3">
        <H className={heading}>Respons</H>
        {ok.map((r) => (
          <div key={r.status} className="flex flex-col gap-1">
            <p className="font-semibold">
              <span className="font-mono">{r.status}</span> {r.description}
            </p>
            {isBinary(r) ? (
              <p className="text-sm text-muted">Isi berkas (biner).</p>
            ) : r.schema ? (
              <SchemaTree doc={doc} schema={r.schema} requiredText="selalu ada" />
            ) : (
              <p className="text-sm text-muted">Tanpa isi.</p>
            )}
          </div>
        ))}
      </section>

      {errors.length > 0 && (
        <section className="flex flex-col gap-2">
          <H className={heading}>Kode error</H>
          <p className="text-sm text-muted">
            Bentuk jawaban: <code className="font-mono break-all">{'{"error":{"code","message"}}'}</code>
          </p>
          <ul className="flex flex-col divide-y divide-border">
            {errors.map((r) => {
              const row = errorRow(r);
              return (
                <li key={r.status} className="flex gap-3 py-1.5">
                  <span className="font-mono font-semibold">{r.status}</span>
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="text-sm">{row.text}</p>
                    <p className="flex flex-wrap gap-1">
                      {row.codes.map((c) => (
                        <code key={c} className="rounded bg-surface-muted px-1 font-mono text-xs break-all">
                          {c}
                        </code>
                      ))}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

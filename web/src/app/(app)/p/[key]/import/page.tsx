"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { useProjects } from "@/lib/queries";
import { useProject } from "@/lib/sync/useProject";
import {
  MAX_EXPORT_BYTES,
  buildImportBody,
  defaultListMap,
  defaultMemberMap,
  parseTrelloExport,
  summarizeImport,
  type LabelMode,
  type ParsedTrello,
} from "@/lib/trello";
import type { Project } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";

const IMPORT_TIMEOUT_MS = 120_000;
const UNCERTAIN = "Impor belum pasti selesai. Periksa papan sebelum mencoba lagi.";
const NOT_TRELLO = "Bukan file export Trello";

const selectClass = "min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10";

function Message({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold">
      {children}
    </p>
  );
}

export default function TrelloImportPage() {
  const params = useParams<{ key: string }>();
  const me = useUser();
  let key: string | null;
  try {
    key = decodeURIComponent(params.key).toUpperCase();
  } catch {
    key = null;
  }
  const projects = useProjects();
  if (me.role !== "admin") return <Message>Anda tidak punya akses</Message>;
  if (key === null) return <Message>Proyek tidak ditemukan</Message>;
  if (projects.isPending) return <Message>Memuat…</Message>;
  if (projects.isError) return <Message>Gagal memuat proyek.</Message>;
  const project = projects.data.find((p) => p.key === key);
  if (!project) return <Message>Proyek tidak ditemukan</Message>;
  return <Wizard key={project.id} project={project} />;
}

/** What a Trello import cannot bring over; stated on the review step. */
const NOT_IMPORTED =
  "Checklist, lampiran, dan tautan kartu tidak ikut diimpor. Trello hanya mengekspor ±1000 aktivitas terbaru, jadi komentar lama pada papan besar bisa tidak lengkap.";

const STEPS = ["Berkas", "Daftar", "Anggota", "Opsi", "Tinjau"] as const;

interface Result {
  imported_items: number;
  imported_comments: number;
  skipped: number;
}

function Wizard({ project }: { project: Project }) {
  const state = useProject(project.id);
  const boardHref = `/p/${encodeURIComponent(project.key)}`;
  const [step, setStep] = useState(0);
  const [file, setFile] = useState<{ raw: unknown; parsed: ParsedTrello } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [listMap, setListMap] = useState<Record<string, string>>({});
  const [memberMap, setMemberMap] = useState<Record<string, string | null>>({});
  const [includeArchived, setIncludeArchived] = useState(false);
  const [labelMode, setLabelMode] = useState<LabelMode>("create");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, [step, result]);

  const back = (to: number) => {
    setError(null);
    setUncertain(false);
    setStep(to);
  };

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    setFile(null);
    setFileError(null);
    if (!f) return;
    if (f.size > MAX_EXPORT_BYTES) return setFileError("File terlalu besar (maks 20 MB)");
    let raw: unknown;
    try {
      raw = JSON.parse(await f.text());
    } catch {
      return setFileError(NOT_TRELLO);
    }
    const parsed = parseTrelloExport(raw);
    if ("error" in parsed) return setFileError(NOT_TRELLO);
    setFile({ raw, parsed });
    setListMap(defaultListMap(parsed.lists, state.statuses));
    setMemberMap(defaultMemberMap(parsed.members, state.members));
  }

  async function submit() {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      const out = await apiFetch<Result>(`/api/projects/${project.id}/import/trello`, {
        method: "POST",
        json: buildImportBody({ board: file.raw, listMap, memberMap, labelMode, includeArchived }),
        mutationId: newMutationId(),
        timeoutMs: IMPORT_TIMEOUT_MS,
      });
      setResult(out);
    } catch (err) {
      if (err instanceof ApiError && (err.code === "timeout" || err.code === "network")) {
        setUncertain(true);
      } else if (err instanceof ApiError && err.code === "invalid_mapping") {
        setError("Pemetaan tidak valid. Periksa pemetaan daftar dan anggota, lalu coba lagi.");
      } else {
        setError(err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.");
      }
    } finally {
      setBusy(false);
    }
  }

  const header = (
    <header className="flex flex-col gap-2">
      <Link href={`${boardHref}/settings`} className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-accent-text hover:underline md:min-h-9">
        <ArrowLeft aria-hidden className="size-4" />
        Kembali ke pengaturan
      </Link>
      <h1 className="text-2xl font-bold">
        Impor dari Trello ke <span aria-hidden>{project.emoji}</span> {project.name}
      </h1>
    </header>
  );

  if (state.status === "forbidden") return <Message>Anda tidak lagi punya akses ke proyek ini</Message>;
  if (state.status !== "ready") return <div className="mx-auto max-w-3xl">{header}<Message>Memuat proyek…</Message></div>;

  const parsed = file?.parsed ?? null;
  const h2 = "text-lg font-semibold outline-none";
  const nav = (onBack: () => void, next?: { label: string; onClick: () => void; disabled?: boolean }) => (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="secondary" onClick={onBack}>
        Kembali
      </Button>
      {next && (
        <Button onClick={next.onClick} disabled={next.disabled}>
          {next.label}
        </Button>
      )}
    </div>
  );
  const title = (text: string) => (
    <h2 ref={heading} tabIndex={-1} className={h2}>
      {text}
    </h2>
  );

  if (result) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        {header}
        <section aria-labelledby="hasil" className="flex flex-col gap-4 rounded-card border border-border bg-surface p-4">
          <h2 id="hasil" ref={heading} tabIndex={-1} className={h2}>
            Impor selesai
          </h2>
          <p role="status" data-testid="import-result">
            {result.imported_items} task dan {result.imported_comments} komentar diimpor, {result.skipped} dilewati
          </p>
          <div>
            <Link href={boardHref} className="inline-flex min-h-11 items-center justify-center rounded-control bg-accent-text px-4 font-semibold text-on-accent hover:brightness-110 md:min-h-9">
              Buka papan
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const summary = parsed ? summarizeImport(parsed, listMap, includeArchived) : { toImport: 0, skipped: 0 };
  const mappedMembers = Object.values(memberMap).filter(Boolean).length;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      {header}
      <ol aria-label="Langkah impor" className="flex flex-wrap gap-2 text-sm">
        {STEPS.map((name, i) => (
          <li
            key={name}
            aria-current={i === step ? "step" : undefined}
            className={`rounded-control border px-3 py-1 ${i === step ? "border-accent-text font-semibold text-accent-text" : "border-border text-muted"}`}
          >
            {i + 1}. {name}
          </li>
        ))}
      </ol>

      <section aria-label={STEPS[step]} className="flex flex-col gap-4 rounded-card border border-border bg-surface p-4">
        {step === 0 && (
          <>
            {title("Pilih file export Trello")}
            <p className="text-sm text-muted">Di Trello: menu papan, Cetak, ekspor, lalu Ekspor sebagai JSON. Ukuran maksimal 20 MB.</p>
            <div className="flex flex-col gap-1">
              <label htmlFor="trello-file" className="text-sm font-semibold">
                File export (.json)
              </label>
              <input id="trello-file" type="file" accept=".json,application/json" onChange={(e) => void pick(e)} className="min-h-11 text-base" />
            </div>
            <FormError message={fileError} />
            {parsed && (
              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1" data-testid="file-summary">
                <dt className="text-muted">Papan</dt>
                <dd className="font-semibold">{parsed.name || "(tanpa nama)"}</dd>
                <dt className="text-muted">Daftar</dt>
                <dd>{parsed.lists.length}</dd>
                <dt className="text-muted">Kartu</dt>
                <dd>
                  {parsed.cardCount} ({parsed.archivedCount} diarsipkan)
                </dd>
                <dt className="text-muted">Anggota</dt>
                <dd>{parsed.members.length}</dd>
                <dt className="text-muted">Label</dt>
                <dd>{parsed.labels.length}</dd>
              </dl>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Link href={`${boardHref}/settings`} className="inline-flex min-h-11 items-center justify-center rounded-control border border-border bg-surface px-4 font-semibold hover:bg-bg md:min-h-9">
                Kembali
              </Link>
              <Button onClick={() => setStep(1)} disabled={!parsed}>
                Lanjut
              </Button>
            </div>
          </>
        )}

        {step === 1 && parsed && (
          <>
            {title("Petakan daftar ke status")}
            <p className="text-sm text-muted">
              Pilih status tujuan tiap daftar Trello. Daftar yang dilewati tidak diimpor. Daftar Trello yang diarsipkan tidak ditawarkan, dan kartunya dilewati.
            </p>
            {parsed.lists.length === 0 && <p className="text-muted">Tidak ada daftar terbuka di export ini.</p>}
            <ul className="flex flex-col gap-3">
              {parsed.lists.map((l) => (
                <li key={l.id} className="flex flex-col gap-1">
                  <label htmlFor={`list-${l.id}`} className="text-sm font-semibold">
                    {l.name || "(tanpa nama)"} <span className="font-normal text-muted">({l.cardCount} kartu)</span>
                  </label>
                  <select id={`list-${l.id}`} value={listMap[l.id] ?? ""} onChange={(e) => setListMap({ ...listMap, [l.id]: e.target.value })} className={selectClass}>
                    {state.statuses.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                    <option value="">Lewati</option>
                  </select>
                </li>
              ))}
            </ul>
            {nav(() => back(0), { label: "Lanjut", onClick: () => setStep(2) })}
          </>
        )}

        {step === 2 && parsed && (
          <>
            {title("Petakan anggota")}
            <p className="text-sm text-muted">
              Anggota yang tidak dipetakan tidak jadi penanggung jawab, dan komentarnya diimpor dengan nama penulis seperti &ldquo;Nama (Trello)&rdquo;.
            </p>
            {parsed.members.length === 0 && <p className="text-muted">Tidak ada anggota di export ini.</p>}
            <ul className="flex flex-col gap-3">
              {parsed.members.map((m) => (
                <li key={m.id} className="flex flex-col gap-1">
                  <label htmlFor={`member-${m.id}`} className="text-sm font-semibold">
                    {m.fullName || m.username || "(tanpa nama)"}
                    {m.username && <span className="font-normal text-muted"> @{m.username}</span>}
                  </label>
                  <select
                    id={`member-${m.id}`}
                    value={memberMap[m.id] ?? ""}
                    onChange={(e) => setMemberMap({ ...memberMap, [m.id]: e.target.value || null })}
                    className={selectClass}
                  >
                    <option value="">Tidak dipetakan</option>
                    {state.members.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                </li>
              ))}
            </ul>
            {nav(() => back(1), { label: "Lanjut", onClick: () => setStep(3) })}
          </>
        )}

        {step === 3 && parsed && (
          <>
            {title("Opsi")}
            <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
              <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} className="mt-1 size-5 accent-[var(--color-accent-text)]" />
              <span className="flex flex-col">
                <span className="font-semibold">Sertakan kartu yang diarsipkan ({parsed.archivedCount})</span>
                <span className="text-sm text-muted">Kartu arsip masuk ke status Done yang pertama.</span>
              </span>
            </label>
            <fieldset className="flex flex-col gap-1">
              <legend className="text-sm font-semibold">Label ({parsed.labels.length})</legend>
              {(
                [
                  ["create", "Buat label baru"],
                  ["skip", "Lewati label"],
                ] as const
              ).map(([value, text]) => (
                <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
                  <input type="radio" name="label-mode" value={value} checked={labelMode === value} onChange={() => setLabelMode(value)} className="size-5 accent-[var(--color-accent-text)]" />
                  <span>{text}</span>
                </label>
              ))}
            </fieldset>
            {nav(() => back(2), { label: "Lanjut", onClick: () => setStep(4) })}
          </>
        )}

        {step === 4 && parsed && (
          <>
            {title("Tinjau dan impor")}
            <ul className="list-disc pl-5" data-testid="review">
              <li>
                {summary.toImport} kartu akan diimpor ke {project.name}
                {labelMode === "create" ? ", label dibuat baru" : ", label dilewati"}.
              </li>
              <li>
                {summary.skipped} kartu dilewati (daftar tidak dipetakan, daftar yang diarsipkan{includeArchived ? "" : ", atau kartu arsip"}).
              </li>
              <li>
                {mappedMembers} dari {parsed.members.length} anggota dipetakan; komentar anggota lain diimpor sebagai &ldquo;Nama (Trello)&rdquo;.
              </li>
            </ul>
            <p className="rounded-control border border-border bg-bg px-3 py-2 text-sm">{NOT_IMPORTED}</p>
            {uncertain && (
              <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
                {UNCERTAIN}
              </p>
            )}
            <FormError message={error} />
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="secondary" onClick={() => back(3)} disabled={busy}>
                Kembali
              </Button>
              {uncertain ? (
                <Link href={boardHref} className="inline-flex min-h-11 items-center justify-center rounded-control bg-accent-text px-4 font-semibold text-on-accent hover:brightness-110 md:min-h-9">
                  Buka papan
                </Link>
              ) : (
                <Button onClick={() => void submit()} loading={busy}>
                  Impor
                </Button>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

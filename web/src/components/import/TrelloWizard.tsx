"use client";

import { useCallback, useId, useMemo, useRef, useState } from "react";
import { FormError } from "@/components/ui/FormError";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { deletedText, num, resultText } from "@/lib/csvImport";
import { FILE_TOO_LARGE, IMPORT_DEADLINE_MS, importErrorText, withDeadline } from "@/lib/importRun";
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
import { Check, ReviewList, type WizardProps } from "./CsvImportWizard";
import { FileDrop } from "./FileDrop";
import { ImportStepper, StepHeading, StepNav } from "./ImportStepper";
import { MappingList, memberOptions, type MappingRow } from "./MappingList";
import { Finished, Running, Uncertain } from "./Outcome";
import { useImportRun } from "./useImportRun";

const ALL_DUPLICATES = "Semua kartu di berkas ini sudah pernah diimpor. Tidak ada task baru.";
const NOT_TRELLO = "Berkas bukan ekspor papan Trello.";

/** What a Trello import cannot bring over; stated on the review step. */
const NOT_IMPORTED =
  "Checklist, lampiran, dan tautan kartu tidak ikut diimpor. Trello hanya mengekspor ±1000 aktivitas terbaru, jadi komentar lama pada papan besar bisa tidak lengkap.";
/** The Trello importer writes card by card, slower than the CSV one. */
const HOLDS = "Impor besar menahan perubahan di proyek ini hingga satu menit.";

interface Result {
  imported_items: number;
  imported_comments: number;
  skipped: number;
  duplicates: number;
  duplicates_deleted: number;
}

function offeredOnly<T extends string | null>(map: Record<string, T>, offered: Set<string>, none: T): Record<string, T> {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v && offered.has(v) ? v : none]));
}

/** The api's "Pemetaan tidak valid" does not say where to look. */
const errorText = (err: unknown) =>
  err instanceof ApiError && err.code === "invalid_mapping" ? "Pemetaan tidak valid. Periksa langkah Status dan Orang, lalu coba lagi." : importErrorText(err);

/** Trello's JSON export through the shared five steps. The browser reads the file itself; the whole board is sent only by Impor. */
export function TrelloWizard({ project, statuses, members, userId, onStep }: WizardProps) {
  const id = useId();
  const boardHref = `/p/${encodeURIComponent(project.key)}`;
  const [step, setStep] = useState(0);
  const [moved, setMoved] = useState(false);
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [board, setBoard] = useState<{ raw: unknown; parsed: ParsedTrello } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [lists, setListMap] = useState<Record<string, string>>({});
  const [people, setMemberMap] = useState<Record<string, string | null>>({});
  const [includeArchived, setIncludeArchived] = useState(false);
  const [labelMode, setLabelMode] = useState<LabelMode>("create");
  const { run, start, dismissError, reset } = useImportRun<Result>({ userId, projectId: project.id, source: "trello" });

  const parsed = board?.parsed ?? null;
  const turn = useRef(0);
  // A status deleted from the project or a member without access meanwhile counts as not mapped.
  const listMap = useMemo(() => offeredOnly(lists, new Set(statuses.map((s) => s.id)), ""), [lists, statuses]);
  const memberMap = useMemo(() => offeredOnly(people, new Set(members.map((m) => m.id)), null), [people, members]);
  const editList = useCallback((key: string, value: string) => setListMap((m) => ({ ...m, [key]: value })), []);
  const editMember = useCallback((key: string, value: string) => setMemberMap((m) => ({ ...m, [key]: value || null })), []);
  const listRows = useMemo<MappingRow[]>(() => (parsed?.lists ?? []).map((l) => ({ key: l.id, name: l.name, count: `${num(l.cardCount)} kartu` })), [parsed]);
  const listOptions = useMemo(() => [...statuses].sort((a, b) => a.position - b.position).map((s) => ({ value: s.id, label: s.name })), [statuses]);
  const peopleRows = useMemo<MappingRow[]>(
    () => (parsed?.members ?? []).map((m) => ({ key: m.id, name: m.fullName || m.username, sub: m.username ? `@${m.username}` : undefined })),
    [parsed],
  );
  const options = useMemo(() => memberOptions(members), [members]);

  const go = (to: number) => {
    dismissError();
    setMoved(true);
    setStep(to);
    onStep?.(to);
  };

  async function pick(f: File) {
    setFile(null);
    setBoard(null);
    setFileError(null);
    const mine = ++turn.current;
    if (f.size > MAX_EXPORT_BYTES) return setFileError(FILE_TOO_LARGE);
    let raw: unknown;
    try {
      raw = JSON.parse(await f.text());
    } catch {
      raw = null;
    }
    if (mine !== turn.current) return; // another file was picked meanwhile
    const next = parseTrelloExport(raw);
    if ("error" in next) return setFileError(NOT_TRELLO);
    setFile({ name: f.name, size: f.size });
    setBoard({ raw, parsed: next });
    setListMap(defaultListMap(next.lists, statuses));
    setMemberMap(defaultMemberMap(next.members, members));
  }

  function submit() {
    if (!board) return;
    const json = buildImportBody({ board: board.raw, listMap, memberMap, labelMode, includeArchived });
    void start(() =>
      withDeadline(IMPORT_DEADLINE_MS, (signal) =>
        apiFetch<Result>(`/api/projects/${project.id}/import/trello`, { method: "POST", json, mutationId: newMutationId(), signal }),
      ),
    );
  }

  function another() {
    reset();
    setFile(null);
    setBoard(null);
    setFileError(null);
    go(0);
  }

  if (run.result) {
    const deleted = deletedText(run.result);
    return (
      <Finished
        text={resultText(run.result, "kartu dilewati karena pilihan di langkah Status atau Opsi.", ALL_DUPLICATES)}
        details={deleted ? [deleted] : []}
        boardHref={boardHref}
        onAnother={another}
      />
    );
  }

  const summary = parsed ? summarizeImport(parsed, listMap, includeArchived) : { toImport: 0, skipped: 0 };
  const mappedMembers = Object.values(memberMap).filter(Boolean).length;
  const heading = (text: string) => (
    <StepHeading focusKey={String(step)} skipFocus={!moved}>
      {text}
    </StepHeading>
  );

  return (
    <ImportStepper step={step}>
      {step === 0 && (
        <>
          {heading("Pilih berkas ekspor Trello")}
          <p className="text-sm text-muted">Trello: menu papan → Cetak, ekspor, dan bagikan → Ekspor sebagai JSON.</p>
          <FileDrop kind="JSON" accept=".json,application/json" file={file} onPick={(f) => void pick(f)} />
          <FormError message={fileError} />
          {parsed && (
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1" data-testid="file-summary">
              <dt className="text-muted">Papan</dt>
              <dd className="font-semibold [overflow-wrap:anywhere]">{parsed.name || "(tanpa nama)"}</dd>
              <dt className="text-muted">Daftar</dt>
              <dd>{num(parsed.lists.length)}</dd>
              <dt className="text-muted">Kartu</dt>
              <dd>
                {num(parsed.cardCount)} ({num(parsed.archivedCount)} diarsipkan)
              </dd>
              <dt className="text-muted">Orang</dt>
              <dd>{num(parsed.members.length)}</dd>
              <dt className="text-muted">Label</dt>
              <dd>{num(parsed.labels.length)}</dd>
            </dl>
          )}
          <StepNav backHref={`${boardHref}/settings`} next={{ label: "Lanjut", onClick: () => go(1), disabled: !parsed }} />
        </>
      )}

      {step === 1 && parsed && (
        <>
          {heading("Petakan daftar ke status")}
          <p className="text-sm text-muted">
            Pilih status tujuan untuk setiap daftar Trello. Daftar yang dilewati tidak diimpor. Daftar yang diarsipkan di Trello tidak ditawarkan, dan kartunya dilewati.
          </p>
          {parsed.lists.length === 0 ? (
            <p className="text-muted">Tidak ada daftar terbuka di berkas ini.</p>
          ) : (
            <MappingList
              rows={listRows}
              options={listOptions}
              empty="Lewati"
              valueOf={(k) => listMap[k] ?? ""}
              onChange={editList}
              head={{ name: "Daftar di Trello", count: "Jumlah", target: "Status tujuan" }}
              what="daftar"
            />
          )}
          <StepNav onBack={() => go(0)} next={{ label: "Lanjut", onClick: () => go(2) }} />
        </>
      )}

      {step === 2 && parsed && (
        <>
          {heading("Petakan orang")}
          <p className="text-sm text-muted">
            Orang yang tidak dipetakan tidak menjadi penerima tugas, dan komentarnya masuk dengan nama penulis sebagai teks, seperti &ldquo;Nama (Trello)&rdquo;.
          </p>
          {parsed.members.length === 0 ? (
            <p className="text-muted">Tidak ada orang di berkas ini.</p>
          ) : (
            <MappingList
              rows={peopleRows}
              options={options}
              empty="Tidak dipetakan"
              valueOf={(k) => memberMap[k] ?? ""}
              onChange={editMember}
              head={{ name: "Orang di Trello", count: "", target: "Anggota" }}
              what="orang"
            />
          )}
          <StepNav onBack={() => go(1)} next={{ label: "Lanjut", onClick: () => go(3) }} />
        </>
      )}

      {step === 3 && parsed && (
        <>
          {heading("Opsi")}
          <fieldset className="flex flex-col gap-1">
            <legend className="text-sm font-semibold">Label ({num(parsed.labels.length)} di berkas)</legend>
            {(
              [
                ["create", "Buat label baru"],
                ["skip", "Lewati label"],
              ] as const
            ).map(([value, text]) => (
              <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
                <input
                  type="radio"
                  name={`${id}-label`}
                  value={value}
                  checked={labelMode === value}
                  onChange={() => setLabelMode(value)}
                  className="size-5 shrink-0 accent-[var(--color-accent-text)]"
                />
                <span>{text}</span>
              </label>
            ))}
          </fieldset>
          <Check checked={includeArchived} onChange={setIncludeArchived} label={`Sertakan kartu yang diarsipkan (${num(parsed.archivedCount)})`}>
            Kartu arsip masuk ke status Done yang pertama.
          </Check>
          <StepNav onBack={() => go(2)} next={{ label: "Lanjut", onClick: () => go(4) }} />
        </>
      )}

      {step === 4 && parsed && run.since !== null && <Running since={run.since} />}
      {step === 4 && parsed && run.since === null && (
        <>
          <StepHeading focusKey={run.uncertain || run.error !== null ? "after" : "4"}>Tinjau dan impor</StepHeading>
          <FormError message={run.error === null ? null : errorText(run.error)} />
          {run.uncertain && <Uncertain boardHref={boardHref} onAgain={submit} />}
          <div data-testid="review">
            <ReviewList
              lines={[
                `${num(summary.toImport)} kartu akan diimpor ke ${project.emoji} ${project.name}${labelMode === "create" ? ", label dibuat baru" : ", label dilewati"}. Kartu yang sudah pernah diimpor dilewati.`,
                `${num(summary.skipped)} kartu dilewati (daftar tidak dipetakan, daftar yang diarsipkan${includeArchived ? "" : ", atau kartu arsip"}).`,
                `${num(mappedMembers)} dari ${num(parsed.members.length)} orang dipetakan ke anggota.`,
              ]}
            />
          </div>
          <p className="text-sm text-muted">{NOT_IMPORTED}</p>
          <p className="rounded-control border border-border bg-bg px-3 py-2 text-sm font-semibold">{HOLDS}</p>
          <StepNav onBack={() => go(3)} next={run.uncertain ? undefined : { label: run.error === null ? "Impor" : "Coba lagi", onClick: submit }} />
        </>
      )}
    </ImportStepper>
  );
}

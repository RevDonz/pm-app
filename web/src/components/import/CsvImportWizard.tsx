"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";
import {
  ALL_DUPLICATES,
  allStatusesMapped,
  buildMapping,
  checkCsvFile,
  defaultMemberMap,
  defaultStatusMap,
  deletedText,
  errorStep,
  importLabel,
  importTargets,
  isAllDuplicates,
  isTriage,
  num,
  previewCsv,
  resultText,
  reviewText,
  runImport,
  unmappedStatuses,
  type CsvSource,
  type Preview,
  type Result,
} from "@/lib/csvImport";
import { HOLDS, importErrorText, SOURCE_NAME } from "@/lib/importRun";
import type { LabelMode } from "@/lib/trello";
import type { Member, Project, Status } from "@/lib/types";
import { FileDrop } from "./FileDrop";
import { ImportStepper, primaryLink, StepHeading, StepNav, STEPS } from "./ImportStepper";
import { MappingList, memberOptions, type MappingRow } from "./MappingList";
import { Finished, Running, Uncertain, Warnings } from "./Outcome";
import { useImportRun } from "./useImportRun";

const EXPORT_HINT: Record<CsvSource, string> = {
  jira: "Jira: Filter issue → Export → Export Excel CSV (all fields).",
  linear: "Linear: Settings → Import / Export → Export CSV.",
};
const MODULES_LABEL: Record<CsvSource, string> = {
  jira: "Buat modul dari Epic dan Komponen",
  linear: "Buat modul dari Project",
};
const MAP_ALL = "Petakan semua status dulu.";
const UNREADABLE = "Berkas tidak bisa dibaca dari perangkat ini. Pilih berkasnya lagi.";

const radio = "size-5 shrink-0 accent-[var(--color-accent-text)]";

export interface WizardProps {
  project: Pick<Project, "id" | "key" | "name" | "emoji">;
  statuses: Status[];
  members: Member[];
  userId: string;
  /** Told on every step change: the page shows the source picker only on step 0. */
  onStep?: (step: number) => void;
}

/**
 * Jira and Linear: Berkas → Status → Orang → Opsi → Tinjau (spec §5.10.4). The file stays in the browser until
 * Lanjut on step 1 sends it for the preview (which writes nothing). What the user chose is kept apart from the
 * api's suggestions, by name: a new file keeps the options and the choices for names it also has.
 */
export function CsvImportWizard({ project, source, statuses, members, userId, onStep }: WizardProps & { source: CsvSource }) {
  const id = useId();
  const name = SOURCE_NAME[source];
  const boardHref = `/p/${encodeURIComponent(project.key)}`;
  const [step, setStep] = useState(0);
  const [moved, setMoved] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  /** A failed preview: the same file can be sent again. */
  const [retry, setRetry] = useState(false);
  const [reading, setReading] = useState(false);
  const [read, setRead] = useState<{ file: File; preview: Preview } | null>(null);
  const [statusEdits, setStatusEdits] = useState<ReadonlyMap<string, string>>(new Map());
  const [memberEdits, setMemberEdits] = useState<ReadonlyMap<string, string>>(new Map());
  const [labelMode, setLabelMode] = useState<LabelMode>("create");
  const [createModules, setCreateModules] = useState(true);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [triageToIntake, setTriageToIntake] = useState(true);
  const request = useRef<AbortController | null>(null);
  const { run, start, dismissError, forget, reset } = useImportRun<Result>({ userId, projectId: project.id, source });

  // A preview holds the api's one import slot: leaving the page gives it back. (An import is never aborted.)
  useEffect(() => () => request.current?.abort(), []);

  const p = read?.preview ?? null;
  const targets = useMemo(() => importTargets(statuses), [statuses]);

  // Suggestions, then the user's choices; anything that left the project meanwhile (a deleted status, a member
  // without access) is dropped, so it shows as not mapped again.
  const statusMap = useMemo(() => {
    const out: Record<string, string> = p ? defaultStatusMap(p, statuses) : {};
    const offered = new Set(targets.map((s) => s.id));
    for (const s of p?.statuses ?? []) {
      const chosen = statusEdits.get(s.name);
      if (chosen === undefined) continue;
      if (offered.has(chosen)) out[s.name] = chosen;
      else delete out[s.name];
    }
    return out;
  }, [p, statuses, targets, statusEdits]);
  const memberMap = useMemo(() => {
    const out: Record<string, string | null> = p ? defaultMemberMap(p, members) : {};
    const offered = new Set(members.map((m) => m.id));
    for (const x of p?.people ?? []) {
      const chosen = memberEdits.get(x.key);
      if (chosen !== undefined) out[x.key] = offered.has(chosen) ? chosen : null;
    }
    return out;
  }, [p, members, memberEdits]);

  const editStatus = useCallback((key: string, value: string) => setStatusEdits((m) => new Map(m).set(key, value)), []);
  const editMember = useCallback((key: string, value: string) => setMemberEdits((m) => new Map(m).set(key, value)), []);

  const statusRows = useMemo<MappingRow[]>(
    () =>
      (p?.statuses ?? []).map((s) => ({
        key: s.name,
        name: s.name || "(tanpa status)",
        count: `${num(s.count)} issue`,
        fixed: p && triageToIntake && isTriage(p, s.name) ? "Menjadi permintaan Intake" : undefined,
      })),
    [p, triageToIntake],
  );
  const statusOptions = useMemo(() => targets.map((s) => ({ value: s.id, label: s.name })), [targets]);
  const peopleRows = useMemo<MappingRow[]>(
    () => (p?.people ?? []).map((x) => ({ key: x.key, name: x.name || x.key, sub: x.email && x.email !== x.name ? x.email : undefined, count: `${num(x.count)} kali` })),
    [p],
  );
  const options = useMemo(() => memberOptions(members), [members]);

  const go = (to: number) => {
    dismissError();
    setMoved(true);
    setStep(to);
    onStep?.(to);
  };

  function pick(f: File) {
    const bad = checkCsvFile(f);
    reset(); // what happened to the last file's import is not about this one
    setRead(null);
    setRetry(false);
    setFile(bad ? null : f);
    setFileError(bad);
  }

  /** Lanjut on step 1: the first time the file leaves the browser. */
  async function readFile() {
    if (!file || request.current) return;
    if (read?.file === file) return go(1);
    const ctl = new AbortController();
    request.current = ctl;
    setReading(true);
    setFileError(null);
    setRetry(false);
    try {
      // A copy in memory: what is imported is what was previewed, also when the file changes on disk meanwhile.
      const copy = await file.arrayBuffer().then(
        (b) => new File([b], file.name, { type: "text/csv" }),
        () => null,
      );
      if (copy === null) {
        setFile(null);
        setFileError(UNREADABLE);
        return;
      }
      const preview = await previewCsv(project.id, source, copy, ctl.signal);
      if (preview.issues === 0) {
        setFileError("Berkas ini tidak berisi issue yang bisa diimpor.");
        return;
      }
      setFile(copy);
      setRead({ file: copy, preview });
      if (!isAllDuplicates(preview)) go(1);
    } catch (err) {
      if (ctl.signal.aborted) return; // Batal
      setFileError(importErrorText(err));
      // Nothing to send again when the file itself is the problem.
      setRetry(errorStep(err) !== 0);
    } finally {
      request.current = null;
      setReading(false);
    }
  }

  function submit() {
    if (!read) return;
    // "Impor lagi" after a lost answer: a status deleted since then has to be mapped again first.
    if (!allStatusesMapped(read.preview, statusMap, triageToIntake)) return go(1);
    const mapping = buildMapping({ statusMap, memberMap, labelMode, createModules, includeArchived, triageToIntake });
    void start(() => runImport(project.id, source, read.file, mapping));
  }

  /** A refusal about the file itself: step Berkas keeps the reason and asks for another one. */
  function needsOtherFile() {
    const why = importErrorText(run.error);
    go(0);
    setRead(null);
    setRetry(false);
    setFileError(why);
  }

  function another() {
    reset();
    setFile(null);
    setRead(null);
    setFileError(null);
    go(0);
  }

  // --- the result ---
  if (run.result) {
    const r = run.result;
    const made = [
      [r.created_labels, "label"],
      [r.created_modules, "modul"],
      [r.created_cycles, "siklus"],
    ].filter(([n]) => Number(n) > 0);
    const details = [
      deletedText(r),
      made.length > 0 && `Dibuat baru: ${made.map(([n, what]) => `${num(Number(n))} ${what}`).join(", ")}.`,
      r.imported_items > 0 && triageToIntake && p?.statuses.some((s) => isTriage(p, s.name)) && "Issue Triage yang masuk ada di tab Intake.",
    ].filter((d): d is string => !!d);
    return <Finished text={resultText(r)} details={details} warnings={r.warnings} boardHref={boardHref} onAnother={another} />;
  }

  const missing = p ? unmappedStatuses(p, statusMap, triageToIntake) : [];
  const mappedPeople = p ? p.people.filter((x) => memberMap[x.key]).length : 0;
  const heading = (text: string) => (
    <StepHeading focusKey={String(step)} skipFocus={!moved}>
      {text}
    </StepHeading>
  );
  const mapAll = missing.length > 0 && (
    <p id={`${id}-map`} role="status" className="text-sm font-semibold text-warning-fg">
      {MAP_ALL}
      {p && p.statuses.length > missing.length && <span className="font-normal"> Tersisa {num(missing.length)}.</span>}
    </p>
  );
  const allDuplicates = !!p && isAllDuplicates(p);

  return (
    <ImportStepper step={step}>
      {step === 0 && (
        <>
          {heading(`Pilih berkas ekspor ${name}`)}
          <p className="text-sm text-muted">{EXPORT_HINT[source]}</p>
          <FileDrop kind="CSV" accept=".csv,text/csv" file={file} disabled={reading} onPick={pick} />
          <p className="text-sm text-muted">Berkas baru dikirim ke server saat Anda menekan Lanjut, dan belum ada task yang dibuat sampai langkah terakhir.</p>
          <FormError message={fileError} />
          {reading && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="status" className="font-semibold">
                Membaca berkas…
              </p>
              <Button variant="ghost" onClick={() => request.current?.abort()}>
                Batal
              </Button>
            </div>
          )}
          {allDuplicates && p && (
            <div data-testid="all-duplicates" className="flex flex-col gap-3 rounded-control border border-border bg-bg p-3">
              <div role="status" className="flex flex-col gap-1">
                <p className="font-semibold">{ALL_DUPLICATES}</p>
                {deletedText(p) && <p className="text-sm text-muted">{deletedText(p)}</p>}
              </div>
              <div>
                <Link href={boardHref} className={primaryLink}>
                  Buka papan
                </Link>
              </div>
            </div>
          )}
          <StepNav
            backHref={`${boardHref}/settings`}
            next={{ label: retry ? "Coba lagi" : "Lanjut", onClick: () => void readFile(), disabled: !file || allDuplicates || (fileError !== null && !retry), loading: reading }}
          />
        </>
      )}

      {step === 1 && p && (
        <>
          {heading("Petakan status")}
          <p className="text-sm text-muted">
            Pilih status tujuan untuk setiap status di berkas. Status Menunggu Konfirmasi tidak ditawarkan, supaya impor tidak mengirim email ke pemohon.
          </p>
          <MappingList
            rows={statusRows}
            options={statusOptions}
            empty="Pilih status…"
            valueOf={(k) => (Object.hasOwn(statusMap, k) ? statusMap[k] : "")}
            onChange={editStatus}
            required
            head={{ name: `Status di ${name}`, count: "Jumlah", target: "Status tujuan" }}
            what="status"
          />
          <StepNav onBack={() => go(0)} next={{ label: "Lanjut", onClick: () => go(2), disabled: missing.length > 0 }} help={mapAll} />
        </>
      )}

      {step === 2 && p && (
        <>
          {heading("Petakan orang")}
          <p className="text-sm text-muted">
            Orang yang dipetakan menjadi penerima tugasnya; yang tidak dipetakan tidak.
            {source === "jira" &&
              " Komentar selalu masuk sebagai teks, bukan atas nama anggota: penulisnya tercatat “Nama (Jira)”, atau hanya “Jira” bila orangnya tidak dipetakan."}
          </p>
          {p.people.length === 0 ? (
            <p className="text-muted">Tidak ada orang di berkas ini.</p>
          ) : (
            <>
              <p role="status" className="text-sm font-semibold">
                {num(mappedPeople)} dari {num(p.people.length)} orang dipetakan.
              </p>
              <MappingList
                rows={peopleRows}
                options={options}
                empty="Tidak dipetakan"
                valueOf={(k) => memberMap[k] ?? ""}
                onChange={editMember}
                head={{ name: `Orang di ${name}`, count: "Muncul", target: "Anggota" }}
                what="orang"
              />
            </>
          )}
          <StepNav onBack={() => go(1)} next={{ label: "Lanjut", onClick: () => go(3) }} />
        </>
      )}

      {step === 3 && p && (
        <>
          {heading("Opsi")}
          <fieldset className="flex flex-col gap-1">
            <legend className="text-sm font-semibold">
              Label ({num(p.labels.length)} di berkas, {num(p.labels.filter((l) => !l.exists).length)} belum ada di proyek)
            </legend>
            {(
              [
                ["create", "Buat label baru"],
                ["skip", "Lewati label"],
              ] as const
            ).map(([value, text]) => (
              <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
                <input type="radio" name={`${id}-label`} value={value} checked={labelMode === value} onChange={() => setLabelMode(value)} className={radio} />
                <span>{text}</span>
              </label>
            ))}
          </fieldset>
          <div className="flex flex-col gap-1">
            <Check checked={createModules} onChange={setCreateModules} label={MODULES_LABEL[source]}>
              {num(p.modules.length)} modul di berkas, {num(p.modules.filter((m) => !m.exists).length)} belum ada di proyek. Modul yang sudah ada tetap dipakai.
            </Check>
            {source === "linear" && (
              <>
                <Check checked={includeArchived} onChange={setIncludeArchived} label="Sertakan issue yang diarsipkan">
                  Yang tujuannya status selesai atau dibatalkan masuk ke Arsip. Yang tujuannya status terbuka tetap dilewati.
                </Check>
                <Check checked={triageToIntake} onChange={setTriageToIntake} label="Jadikan issue Triage permintaan Intake">
                  Bila tidak, status Triage perlu dipetakan seperti status lain.
                </Check>
              </>
            )}
          </div>
          {mapAll && (
            <div>
              <Button variant="secondary" onClick={() => go(1)}>
                Ke langkah Status
              </Button>
            </div>
          )}
          <StepNav onBack={() => go(2)} next={{ label: "Lanjut", onClick: () => go(4), disabled: missing.length > 0 }} help={mapAll} />
        </>
      )}

      {step === 4 && p && run.since !== null && <Running since={run.since} />}
      {step === 4 && p && run.since === null && (
        <>
          <StepHeading focusKey={run.uncertain || run.error !== null ? "after" : "4"}>Tinjau dan impor</StepHeading>
          {/* On top, where the focus lands: what happened to the last attempt. */}
          <FormError message={run.error === null ? null : importErrorText(run.error)} />
          {run.uncertain && <Uncertain boardHref={boardHref} onOpenBoard={forget} onAgain={submit} />}
          <div className="flex flex-col gap-2">
            <p data-testid="review" className="font-semibold">
              {reviewText(p)}
            </p>
            <ReviewList
              lines={[
                `Tujuan: ${project.emoji} ${project.name}.`,
                p.duplicates > 0 && "Yang sudah pernah diimpor dilewati.",
                deletedText(p),
                source === "linear" &&
                  (includeArchived
                    ? "Jumlah task bisa lebih sedikit: issue yang diarsipkan dengan status tujuan terbuka dilewati."
                    : "Jumlah task bisa lebih sedikit: issue yang diarsipkan di Linear dilewati."),
                p.people.length > 0 && `${num(mappedPeople)} dari ${num(p.people.length)} orang dipetakan ke anggota.`,
                labelMode === "skip" ? "Label dilewati." : null,
                p.cycles.length > 0 && cyclesText(p),
                ...p.notes,
              ]}
            />
          </div>
          <Warnings warnings={p.warnings} />
          <p className="rounded-control border border-border bg-bg px-3 py-2 text-sm font-semibold">{HOLDS}</p>
          {mapAll}
          <StepNav
            onBack={() => go(3)}
            next={
              run.uncertain
                ? undefined
                : missing.length > 0
                  ? { label: "Ke langkah Status", onClick: () => go(1) }
                  : (nextAfterError(run.error, go, needsOtherFile) ?? { label: run.error === null ? importLabel(p) : "Coba lagi", onClick: submit })
            }
          />
        </>
      )}
    </ImportStepper>
  );
}

/** A refusal that another step can fix leads there instead of offering the same request again. */
function nextAfterError(err: unknown, go: (step: number) => void, needsOtherFile: () => void) {
  const to = err === null ? null : errorStep(err);
  return to === null ? null : { label: `Ke langkah ${STEPS[to]}`, onClick: () => (to === 0 ? needsOtherFile() : go(to)) };
}

function cyclesText(p: Preview): string {
  const no = p.cycles.filter((c) => !c.importable).length;
  const yes = p.cycles.length - no;
  return [yes > 0 && `${num(yes)} siklus ikut diimpor.`, no > 0 && `${num(no)} siklus tidak diimpor karena bertumpuk dengan siklus proyek.`].filter(Boolean).join(" ");
}

export function ReviewList({ lines }: { lines: (string | false | null | undefined)[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
      {lines
        .filter((l): l is string => !!l)
        .map((l) => (
          <li key={l} className="[overflow-wrap:anywhere]">
            {l}
          </li>
        ))}
    </ul>
  );
}

export function Check({ checked, onChange, label, children }: { checked: boolean; onChange: (on: boolean) => void; label: string; children?: React.ReactNode }) {
  const id = useId();
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-labelledby={`${id}-l`} aria-describedby={children ? `${id}-d` : undefined} className={`mt-0.5 ${radio}`} />
      <span className="flex flex-col">
        <span id={`${id}-l`} className="font-semibold">
          {label}
        </span>
        {children && (
          <span id={`${id}-d`} className="text-sm text-muted">
            {children}
          </span>
        )}
      </span>
    </label>
  );
}

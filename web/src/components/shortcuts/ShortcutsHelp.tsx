"use client";

import Link from "next/link";
import { useSyncExternalStore, type ReactNode } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { ENABLED_LAYOUTS, LAYOUT_META } from "@/lib/layouts";
import { isMac } from "@/lib/shortcuts";

/** One key: the glyph for the eye, its name for screen readers when the glyph has none ("⌘"). */
interface Key {
  label: string;
  spoken?: string;
}

interface Row {
  /** Keys pressed together; a sequence ("G lalu B") is a list of steps. */
  steps: Key[][];
  /** The steps are alternatives ("Enter atau F2"), not a sequence. */
  either?: boolean;
  what: string;
}

const k = (label: string, spoken?: string): Key => ({ label, spoken });
const one = (label: string, spoken?: string): Key[][] => [[k(label, spoken)]];
const LEFT = k("←", "Panah kiri");
const RIGHT = k("→", "Panah kanan");
const g = (key: string): Key[][] => [[k("G")], [k(key)]];

function mod(mac: boolean): Key {
  return mac ? k("⌘", "Command") : k("Ctrl");
}

/** Desktop: two columns, Navigasi and under it Tabel on the right (in reading order Navigasi stays second), Gantt last on the left. */
const PLACE = [
  "md:col-start-1 md:row-start-1",
  "md:col-start-2 md:row-span-2 md:row-start-1",
  "md:col-start-1 md:row-span-2 md:row-start-2",
  "md:col-start-2 md:row-span-2 md:row-start-3",
  "md:col-start-1 md:row-start-4",
];

function groups(mac: boolean): { title: string; hint?: string; rows: Row[] }[] {
  return [
    {
      title: "Umum",
      rows: [
        { steps: [[mod(mac), k("K")]], what: "Cari atau jalankan perintah" },
        { steps: one("N"), what: "Buat task baru" },
        { steps: one("/"), what: "Ke kotak cari" },
        { steps: one("?"), what: "Tampilkan pintasan keyboard" },
        { steps: one("Esc"), what: "Tutup dialog atau panel" },
      ],
    },
    {
      // §5.1 order: the layouts (as they exist, R15), Siklus, Modul, Intake, Halaman, Analitik, Arsip, Inbox.
      title: "Navigasi (G lalu …)",
      rows: [
        ...ENABLED_LAYOUTS.map((l) => ({ steps: g(LAYOUT_META[l].chordKey.toUpperCase()), what: `Ke ${LAYOUT_META[l].label}` })),
        { steps: g("C"), what: "Ke Siklus" },
        { steps: g("M"), what: "Ke Modul" },
        { steps: g("T"), what: "Ke Intake" },
        { steps: g("H"), what: "Ke Halaman" },
        { steps: g("R"), what: "Ke Analitik" },
        { steps: g("A"), what: "Ke Arsip" },
        { steps: g("I"), what: "Buka Inbox" },
      ],
    },
    {
      title: "Task yang terbuka",
      hint: "Berlaku untuk task di panel yang terbuka.",
      rows: [
        { steps: one("S"), what: "Ubah status…" },
        { steps: one("A"), what: "Tugaskan ke…" },
        { steps: one("I"), what: "Tugaskan ke saya" },
        { steps: one("P"), what: "Ubah prioritas…" },
        { steps: one("L"), what: "Ubah label…" },
      ],
    },
    {
      title: "Tabel",
      rows: [
        { steps: one("Panah"), what: "Pindah sel" },
        { steps: [[k("Enter")], [k("F2")]], either: true, what: "Ubah sel" },
        { steps: one("Esc"), what: "Batal" },
        { steps: [[k("Ctrl"), k("Home")], [k("Ctrl"), k("End")]], either: true, what: "Ke awal atau akhir tabel" },
      ],
    },
    {
      title: "Gantt",
      hint: "Untuk bar yang sedang dipilih. Dependensi ditambah di panel task.",
      rows: [
        { steps: [[k("↑", "Panah atas")], [k("↓", "Panah bawah")]], either: true, what: "Pindah task" },
        { steps: [[LEFT], [RIGHT]], either: true, what: "Geser satu hari" },
        { steps: [[k("Shift"), LEFT], [k("Shift"), RIGHT]], either: true, what: "Ubah tenggat" },
        { steps: [[k("[", "Kurung siku buka")], [k("]", "Kurung siku tutup")]], either: true, what: "Ubah tanggal mulai" },
        { steps: one("Enter"), what: "Buka task" },
      ],
    },
  ];
}

function Kbd({ k: key }: { k: Key }) {
  return (
    <kbd className="inline-flex min-w-6 items-center justify-center rounded-[4px] border border-border-strong bg-bg px-1.5 font-sans text-xs font-semibold leading-5 text-text">
      {key.spoken ? (
        <>
          <span aria-hidden>{key.label}</span>
          <span className="sr-only">{key.spoken}</span>
        </>
      ) : (
        key.label
      )}
    </kbd>
  );
}

function Keys({ steps, either = false }: Pick<Row, "steps" | "either">) {
  const out: ReactNode[] = [];
  steps.forEach((step, i) => {
    if (i > 0)
      out.push(
        <span key={`then-${i}`} className="text-xs text-muted">
          {either ? "atau" : "lalu"}
        </span>,
      );
    out.push(
      <span key={i} className="inline-flex items-center gap-1">
        {step.map((key, j) => (
          <Kbd key={j} k={key} />
        ))}
      </span>,
    );
  });
  return <span className="inline-flex shrink-0 items-center gap-1.5">{out}</span>;
}

const noSubscribe = () => () => {};

export interface ShortcutsHelpProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "Pintasan satu tombol" is on. */
  enabled: boolean;
}

/** The "?" overlay (spec §5.11): every shortcut, grouped, with a way to the on/off setting. */
export function ShortcutsHelp({ open, onOpenChange, enabled }: ShortcutsHelpProps) {
  const mac = useSyncExternalStore(noSubscribe, () => isMac(), () => false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Pintasan keyboard" className="md:max-h-[calc(100dvh-2rem)] md:max-w-2xl md:overflow-y-auto">
      <div data-shortcuts-help className="mt-4 flex flex-col gap-5">
        {!enabled && (
          <p className="rounded-control border border-border bg-bg px-3 py-2 text-sm text-text">
            Pintasan satu tombol sedang mati di perangkat ini. Hanya <Kbd k={mod(mac)} /> <Kbd k={k("K")} /> dan <Kbd k={k("Esc")} /> yang aktif.
          </p>
        )}
        <div className="grid gap-x-8 gap-y-5 md:grid-cols-2 md:content-start">
          {groups(mac).map((grp, gi) => (
            <section key={grp.title} aria-labelledby={`pintasan-grup-${gi}`} className={PLACE[gi]}>
              <h3 id={`pintasan-grup-${gi}`} className="text-sm font-semibold text-text">
                {grp.title}
              </h3>
              {grp.hint && <p className="mt-0.5 text-xs text-muted">{grp.hint}</p>}
              <dl className="mt-1">
                {grp.rows.map((r) => (
                  <div key={r.what} className="flex min-h-9 items-center justify-between gap-3 border-b border-border py-1.5 last:border-b-0">
                    <dt className="text-sm text-text">{r.what}</dt>
                    <dd>
                      <Keys steps={r.steps} either={r.either} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <div className="flex flex-col gap-1 border-t border-border pt-3 text-sm text-muted">
          <p>
            <Kbd k={mod(mac)} /> <Kbd k={k("K")} /> selalu membuka palet, juga di dalam editor.
          </p>
          <p>
            <Link
              href="/settings#pintasan"
              onClick={() => onOpenChange(false)}
              className="inline-flex min-h-11 items-center font-semibold text-accent-text underline underline-offset-2 hover:no-underline md:min-h-0"
            >
              Atur pintasan satu tombol
            </Link>
          </p>
        </div>
      </div>
    </Dialog>
  );
}

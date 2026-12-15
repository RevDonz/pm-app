"use client";

// The first view of /docs/api: the two addresses of this server, how to connect, and what a token may do.
// The long form of the same facts is in the OpenAPI description, for readers of openapi.json.

import { Check, ChevronRight, Copy, KeyRound, Minus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { cn } from "@/components/ui/cn";
import { showSnackbar } from "@/lib/snackbar";
import { CodeBlock } from "./CodeBlock";

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    showSnackbar({ text: done });
  } catch {
    showSnackbar({ text: "Gagal menyalin. Pilih teksnya, lalu salin sendiri." });
  }
}

function CopyButton({ text, label, done }: { text: string; label: string; done: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => void copy(text, done)}
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text md:size-9"
    >
      <Copy aria-hidden className="size-4" />
    </button>
  );
}

function Address({ name, use, url }: { name: string; use: string; url: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-surface p-3">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-semibold">{name}</span>
        <span className="text-xs text-muted">{use}</span>
      </p>
      <div className="flex items-center gap-1">
        <code className="min-w-0 flex-1 font-mono text-sm break-all">{url}</code>
        <CopyButton text={url} label={`Salin alamat ${name}`} done={`Alamat ${name} disalin.`} />
      </div>
    </div>
  );
}

const TOKEN = "pm_TOKEN_ANDA";

function recipes(origin: string) {
  const json = (server: object) => JSON.stringify({ mcpServers: { flow: server } }, null, 2);
  return [
    {
      id: "claude-code",
      name: "Claude Code",
      hint: "Jalankan di terminal.",
      code: `claude mcp add --transport http flow ${origin}/mcp \\\n  --header "Authorization: Bearer ${TOKEN}"`,
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      hint: "Tambahkan ke file konfigurasi Claude Desktop. Butuh Node.js; mcp-remote adalah paket pihak ketiga.",
      code: json({ command: "npx", args: ["-y", "mcp-remote", `${origin}/mcp`, "--header", "Authorization:${FLOW_AUTH}"], env: { FLOW_AUTH: `Bearer ${TOKEN}` } }),
    },
    {
      id: "klien-lain",
      name: "Klien lain",
      hint: "Format .mcp.json, untuk klien yang mendukung MCP jarak jauh dengan header.",
      code: json({ type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer ${TOKEN}` } }),
    },
    { id: "curl", name: "curl", hint: "Cek token Anda: daftar proyek yang bisa dilihat.", code: `curl ${origin}/api/projects \\\n  -H "Authorization: Bearer ${TOKEN}"` },
  ];
}

const RIGHTS: [what: string, read: boolean, write: boolean][] = [
  ["Lihat proyek, task, halaman, dan analitik", true, true],
  ["Buat dan ubah task, tambah komentar", false, true],
  ["Tambah atau hapus relasi antar task (REST saja)", false, true],
  ["Buat halaman kosong (lewat MCP saja)", false, true],
  ["Hapus task atau halaman, kelola anggota, bagikan ke publik", false, false],
];

function Right({ yes }: { yes: boolean }) {
  const Icon = yes ? Check : Minus;
  return (
    <td className="px-3 py-2 text-center">
      <Icon aria-hidden className={cn("mx-auto size-4", yes ? "text-accent-text" : "text-muted")} />
      <span className="sr-only">{yes ? "Ya" : "Tidak"}</span>
    </td>
  );
}

const RULES: [string, string][] = [
  ["Token bertindak sebagai siapa?", "Sebagai pemiliknya, dengan peran anggota. Token yang dibatasi proyek hanya melihat proyek itu."],
  ["Halaman umum", "Token tanpa batas proyek bisa membacanya. Lewat MCP, token tulis juga bisa membuat halaman kosong di sana."],
  ["Email ke pemohon", "Token tidak bisa mengisi data pemohon atau memicu email ke pemohon."],
  ["Batas permintaan", "600 per menit per token, 1.200 per pengguna. Jawaban 429 menyertakan Retry-After."],
  ["Bentuk error", '{"error":{"code","message"}}. Data yang disembunyikan dijawab 404, sama seperti data yang tidak ada.'],
  ["Simpan token dengan aman", "File konfigurasi klien menyimpan token apa adanya. Pakai masa berlaku pendek dan batasi proyeknya."],
  ["Pakai alat AI dengan hati-hati", "Teks task dan komentar ditulis orang lain. Periksa tindakan tulis yang diminta alat AI."],
];

export function StartGuide({ origin, level }: { origin: string; level: 2 | 3 }) {
  const H = `h${level}` as const;
  const list = recipes(origin);
  const [tab, setTab] = useState(list[0].id);
  const current = list.find((r) => r.id === tab) ?? list[0];
  const heading = "text-base font-semibold";
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="grid gap-3 md:grid-cols-2">
        <Address name="REST API" use="untuk skrip dan integrasi" url={`${origin}/api`} />
        <Address name="MCP" use="untuk Claude dan agen AI lain" url={`${origin}/mcp`} />
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link href="/settings?tab=token" className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent-text px-4 font-semibold text-on-accent hover:brightness-110 md:min-h-9">
          <KeyRound aria-hidden className="size-4" />
          Buat token
        </Link>
        <p className="text-sm text-muted">Satu token berlaku untuk REST API dan MCP.</p>
      </div>

      <section className="flex min-w-0 flex-col gap-2">
        <H className={heading}>Sambungkan</H>
        <div role="tablist" aria-label="Cara menyambungkan" className="flex flex-wrap gap-1">
          {list.map((r) => (
            <button
              key={r.id}
              type="button"
              role="tab"
              id={`tab-${r.id}`}
              aria-selected={r.id === current.id}
              aria-controls="cara-sambung"
              onClick={() => setTab(r.id)}
              className={cn("min-h-11 rounded-control border px-3 text-sm font-semibold md:min-h-9", r.id === current.id ? "border-accent bg-accent/10 text-accent-text" : "border-border text-muted hover:bg-bg")}
            >
              {r.name}
            </button>
          ))}
        </div>
        <div role="tabpanel" id="cara-sambung" aria-labelledby={`tab-${current.id}`} className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm text-muted">{current.hint}</p>
            <CopyButton text={current.code} label={`Salin contoh ${current.name}`} done="Contoh disalin." />
          </div>
          <CodeBlock code={current.code} label={`Contoh ${current.name}`} />
          <p className="text-xs text-muted">
            Ganti <code className="font-mono">{TOKEN}</code> dengan token Anda.
          </p>
        </div>
      </section>

      <section className="flex min-w-0 flex-col gap-2">
        <H className={heading}>Hak akses token</H>
        <div className="overflow-x-auto rounded-control border border-border">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="bg-surface-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-semibold">Tindakan</th>
                <th scope="col" className="w-16 px-3 py-2 text-center font-semibold">Baca</th>
                <th scope="col" className="w-16 px-3 py-2 text-center font-semibold">Tulis</th>
              </tr>
            </thead>
            <tbody>
              {RIGHTS.map(([what, read, write]) => (
                <tr key={what} className="border-t border-border">
                  <th scope="row" className="px-3 py-2 font-normal">{what}</th>
                  <Right yes={read} />
                  <Right yes={write} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="flex min-w-0 flex-col">
        <H className={cn(heading, "pb-1")}>Aturan lain</H>
        {RULES.map(([q, a]) => (
          <details key={q} className="group border-b border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-control text-sm font-semibold hover:bg-bg md:min-h-9 [&::-webkit-details-marker]:hidden">
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted group-open:rotate-90" />
              {q}
            </summary>
            <p className="max-w-2xl pb-3 pl-6 text-sm break-words text-muted">{a}</p>
          </details>
        ))}
      </section>
    </div>
  );
}

"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { DEFAULT_LABEL_COLOR } from "@/lib/labelPalette";
import { archivedProjectsKey, projectsKey, useUsers } from "@/lib/queries";
import { useProject } from "@/lib/sync/useProject";
import type { Label, Member, Project } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { AutoArchiveSetting } from "@/components/settings/AutoArchiveSetting";
import { DangerZone } from "@/components/settings/DangerZone";
import { StatusSettings } from "@/components/settings/StatusSettings";
import { WebhookSettings } from "@/components/settings/WebhookSettings";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { ColorPicker } from "@/components/ui/ColorPicker";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Terjadi kesalahan. Coba lagi.");

export default function ProjectSettingsPage() {
  return <Settings project={useRouteProject()} />;
}

function Settings({ project }: { project: Project }) {
  const me = useUser();
  const admin = me.role === "admin";
  const state = useProject(project.id);
  const p = state.project ?? project;
  const archived = useRouteArchived();
  // Task counts per status refresh when tasks move on the board or in intake.
  const itemsVersion = useMemo(() => [state.items, state.intake], [state.items, state.intake]);

  return (
    <div className="flex w-full max-w-3xl flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h2 className="text-xl font-bold">Pengaturan proyek</h2>
        {!admin && <p className="text-sm text-muted">Hanya admin yang bisa mengubah pengaturan proyek. Label bisa diubah siapa saja.</p>}
      </header>

      <General project={p} admin={admin} />
      <Members project={p} admin={admin} />
      {admin && (
        <section aria-labelledby="impor" className="flex flex-col gap-3">
          <h3 id="impor" className="text-lg font-semibold">
            Impor
          </h3>
          <p className="text-sm text-muted">Pindahkan task dari ekspor Trello, Jira, atau Linear ke proyek ini.</p>
          <div>
            <Link
              href={`/p/${encodeURIComponent(project.key)}/import`}
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-control border border-border bg-surface px-4 font-semibold hover:bg-bg md:min-h-9"
            >
              <Upload aria-hidden className="size-4" />
              Impor…
            </Link>
          </div>
        </section>
      )}
      {state.status === "forbidden" ? (
        <p role="alert" className="font-semibold text-danger">
          Anda tidak lagi punya akses ke proyek ini
        </p>
      ) : (
        <>
          {/* Custom statuses need a protocol 3 api (hidden after a rollback); a skeleton until the snapshot says. */}
          {(state.fase2 || state.project === null) && (
            <StatusSettings
              projectId={p.id}
              statuses={state.statuses}
              ready={state.project !== null}
              sync={state.sync}
              mode={archived ? "archived" : admin ? "admin" : "member"}
              resyncing={state.resyncing}
              itemsVersion={itemsVersion}
            />
          )}
          <Labels project={p} labels={state.labels} loading={state.project === null} />
        </>
      )}
      {/* Fase 2 settings need a protocol 3 api (hidden after a rollback). */}
      {state.fase2 && <AutoArchiveSetting project={p} admin={admin} />}
      {state.fase2 && admin && <WebhookSettings projectId={p.id} />}
      {state.fase2 && admin && <DangerZone project={p} />}
    </div>
  );
}

function General({ project, admin }: { project: Project; admin: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = useState(project.name);
  const [emoji, setEmoji] = useState(project.emoji);
  const [isPrivate, setIsPrivate] = useState(project.is_private);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setSaved(false);
    if (!name.trim()) return setError("Nama proyek wajib diisi");
    setBusy(true);
    try {
      const out = await apiFetch<Project>(`/api/projects/${project.id}`, {
        method: "PATCH",
        json: { name: name.trim(), emoji: emoji.trim(), is_private: isPrivate },
        mutationId: newMutationId(),
      });
      for (const k of [projectsKey, archivedProjectsKey]) qc.setQueryData<Project[]>(k, (cur) => cur?.map((x) => (x.id === out.id ? out : x)));
      void qc.invalidateQueries({ queryKey: ["project-members", project.id] });
      setName(out.name);
      setSaved(true);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="umum" className="flex flex-col gap-3">
      <h3 id="umum" className="text-lg font-semibold">
        Umum
      </h3>
      {admin ? (
        <form onSubmit={save} noValidate className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
          <Input label="Nama proyek" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          <Input label="Emoji" value={emoji} onChange={(e) => setEmoji(e.target.value)} />
          <p className="text-sm text-muted">
            Kode proyek: <span className="font-semibold text-text">{project.key}</span> (tidak bisa diubah)
          </p>
          <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
            <input
              type="checkbox"
              role="switch"
              checked={isPrivate}
              onChange={(e) => setIsPrivate(e.target.checked)}
              className="mt-1 size-5 accent-[var(--color-accent-text)]"
            />
            <span className="flex flex-col">
              <span className="font-semibold">Proyek privat</span>
              <span className="text-sm text-muted">Hanya anggota proyek yang bisa melihat</span>
            </span>
          </label>
          <FormError message={error} />
          <div className="flex items-center gap-3">
            <Button type="submit" loading={busy}>
              Simpan
            </Button>
            {saved && (
              <p role="status" className="text-sm font-semibold text-success">
                Tersimpan
              </p>
            )}
          </div>
        </form>
      ) : (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 rounded-card border border-border bg-surface p-4">
          <dt className="text-muted">Nama</dt>
          <dd>
            <span aria-hidden>{project.emoji}</span> {project.name}
          </dd>
          <dt className="text-muted">Kode</dt>
          <dd>{project.key}</dd>
          <dt className="text-muted">Akses</dt>
          <dd>{project.is_private ? "Privat: hanya anggota proyek yang bisa melihat" : "Terbuka untuk semua anggota"}</dd>
        </dl>
      )}
    </section>
  );
}

function Members({ project, admin }: { project: Project; admin: boolean }) {
  const qc = useQueryClient();
  const key = ["project-members", project.id] as const;
  const members = useQuery({ queryKey: key, queryFn: () => apiFetch<Member[]>(`/api/projects/${project.id}/members`) });
  const users = useUsers(admin);
  const [pick, setPick] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const list = members.data ?? [];
  const candidates = (users.data ?? []).filter((u) => !list.some((m) => m.id === u.id));

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!pick || busyId) return;
    setError(null);
    setBusyId("add");
    try {
      await apiFetch(`/api/projects/${project.id}/members`, { method: "POST", json: { user_id: pick }, mutationId: newMutationId() });
      setPick("");
      await qc.invalidateQueries({ queryKey: key });
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(m: Member) {
    if (busyId) return;
    setError(null);
    setBusyId(m.id);
    try {
      await apiFetch(`/api/projects/${project.id}/members/${encodeURIComponent(m.id)}`, { method: "DELETE", mutationId: newMutationId() });
      await qc.invalidateQueries({ queryKey: key });
    } catch (err) {
      setError(msg(err)); // 409 last_member carries "Proyek privat harus punya minimal satu anggota"
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section aria-labelledby="anggota" className="flex flex-col gap-3">
      <h3 id="anggota" className="text-lg font-semibold">
        Anggota proyek
      </h3>
      <p className="text-sm text-muted">
        {project.is_private
          ? "Hanya anggota proyek yang bisa melihat proyek ini."
          : "Proyek ini terbuka: semua anggota bisa melihatnya. Daftar di bawah adalah anggota yang ditambahkan secara khusus."}
      </p>
      {members.isPending && (
        <p role="status" className="text-muted">
          Memuat anggota…
        </p>
      )}
      {members.isError && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="font-semibold text-danger">
            {msg(members.error)}
          </p>
          <Button onClick={() => members.refetch()}>Coba lagi</Button>
        </div>
      )}
      {members.data && list.length === 0 && <p className="text-muted">Belum ada anggota yang ditambahkan.</p>}
      {list.length > 0 && (
        <ul aria-label="Daftar anggota proyek" className="divide-y divide-border rounded-card border border-border bg-surface">
          {list.map((m) => (
            <li key={m.id} className="flex items-center gap-3 px-4 py-2">
              <Avatar name={m.name} color={m.avatar_color} />
              <span className="min-w-0 flex-1 truncate font-semibold">{m.name}</span>
              {admin && (
                <Button variant="secondary" aria-label={`Keluarkan ${m.name}`} onClick={() => void remove(m)} loading={busyId === m.id}>
                  Keluarkan
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {admin && (
        <form onSubmit={add} className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-48 flex-1 flex-col gap-1">
            <label htmlFor="add-member" className="text-sm font-semibold">
              Tambah anggota
            </label>
            <select
              id="add-member"
              value={pick}
              onChange={(e) => setPick(e.target.value)}
              className="min-h-11 rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10"
            >
              <option value="">Pilih pengguna…</option>
              {candidates.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" disabled={!pick} loading={busyId === "add"}>
            Tambah
          </Button>
        </form>
      )}
      <FormError message={error} />
    </section>
  );
}

function Labels({ project, labels, loading }: { project: Project; labels: Label[]; loading: boolean }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Label | null>(null);

  return (
    <section aria-labelledby="label" className="flex flex-col gap-3">
      <h3 id="label" className="text-lg font-semibold">
        Label
      </h3>
      {loading && (
        <p role="status" className="text-muted">
          Memuat label…
        </p>
      )}
      {!loading && labels.length === 0 && <p className="text-muted">Belum ada label.</p>}
      {labels.length > 0 && (
        <ul aria-label="Daftar label" className="divide-y divide-border rounded-card border border-border bg-surface">
          {labels.map((l) => (
            <li key={l.id} className="px-4 py-2">
              {editing === l.id ? (
                <LabelForm projectId={project.id} label={l} onDone={() => setEditing(null)} />
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                    <span aria-hidden style={{ backgroundColor: l.color }} className="size-4 shrink-0 rounded-full" />
                    <span className="truncate font-semibold">{l.name}</span>
                  </span>
                  <Button variant="secondary" aria-label={`Ubah label ${l.name}`} onClick={() => setEditing(l.id)}>
                    Ubah
                  </Button>
                  <Button variant="secondary" aria-label={`Hapus label ${l.name}`} onClick={() => setDeleting(l)}>
                    Hapus
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="rounded-card border border-border bg-surface p-4">
        <h4 className="mb-2 font-semibold">Label baru</h4>
        <LabelForm projectId={project.id} />
      </div>
      {deleting && <DeleteLabelDialog label={deleting} onClose={() => setDeleting(null)} />}
    </section>
  );
}

function LabelForm({ projectId, label, onDone }: { projectId: string; label?: Label; onDone?: () => void }) {
  const [name, setName] = useState(label?.name ?? "");
  const [color, setColor] = useState(label?.color ?? DEFAULT_LABEL_COLOR);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const verb = label ? "Simpan" : "Tambah label";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (!name.trim()) return setError("Nama label wajib diisi");
    setBusy(true);
    try {
      const json = { name: name.trim(), color };
      if (label) {
        await apiFetch(`/api/labels/${label.id}`, { method: "PATCH", json, mutationId: newMutationId() });
      } else {
        await apiFetch(`/api/projects/${projectId}/labels`, { method: "POST", json, mutationId: newMutationId() });
        setName("");
        setColor(DEFAULT_LABEL_COLOR);
      }
      onDone?.();
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <Input label="Nama label" value={name} onChange={(e) => setName(e.target.value)} maxLength={50} autoFocus={!!label} />
      <ColorPicker value={color} onChange={setColor} />
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" loading={busy}>
          {verb}
        </Button>
        {onDone && (
          <Button variant="secondary" onClick={onDone} disabled={busy}>
            Batal
          </Button>
        )}
      </div>
    </form>
  );
}

function DeleteLabelDialog({ label, onClose }: { label: Label; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/labels/${label.id}`, { method: "DELETE", mutationId: newMutationId() });
      onClose();
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title="Hapus label"
      description={`Hapus label "${label.name}"? Label akan dilepas dari semua task.`}
    >
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Batal
          </Button>
          <Button variant="danger" onClick={confirm} loading={busy}>
            Hapus
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

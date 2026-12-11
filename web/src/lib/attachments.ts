"use client";

// Attachments of a task (spec §5.6). The list is read through TanStack Query
// under ["attachments", itemId], never the ProjectSync store (the store only
// keeps each item's attachment_count, set from the events without a version
// bump). Uploads go through XMLHttpRequest for the progress; the uploads in
// flight live in a small module store keyed by item, so a panel closed and
// opened again still shows them.
//
// Safety (web-notes "Attachments (T29)"): an <img> only ever points at
// thumbUrl(id) (a JPEG the api rendered itself) or, when has_preview, at the
// original; nothing is ever inlined (no SVG/HTML in the page). The api serves
// every file as a sandboxed download anyway.

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { ApiError, apiFetch, newMutationId } from "./api";
import { compareInstant } from "./instant";
import type { ProjectSync } from "./sync/ProjectSync";
import type { Attachment } from "./types";

/** The api's limit per file (attachments.MaxFileBytes, 20 MiB). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The api's limit per task (attachments.MaxPerItem). */
export const MAX_PER_ITEM = 50;

export const TOO_LARGE = "Ukuran file maksimal 20 MB.";
export const TOO_MANY = "Maksimal 50 lampiran per task.";
export const INTERRUPTED = "Unggahan terputus. Coba lagi.";
export const LOAD_FAILED = "Lampiran tidak bisa dimuat.";
export const DELETE_FAILED = "Lampiran belum bisa dihapus. Coba lagi.";
export const PASTED = "Gambar ditambahkan sebagai lampiran.";
export const PASTED_IN_COMMENT = "Gambar ditambahkan sebagai lampiran task, bukan di komentar.";

export const attachmentsQueryKey = (itemId: string) => ["attachments", itemId] as const;
export const attachmentUrl = (id: string) => `/api/attachments/${encodeURIComponent(id)}`;
export const thumbUrl = (id: string) => `${attachmentUrl(id)}/thumb`;

const sizeFormat = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 1 });
const UNITS = ["KB", "MB", "GB"] as const;

/** "900 B", "1,5 KB", "2,4 MB" (binary units, like the api's 20 MB limit). */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  let v = bytes;
  let unit = -1;
  while (v >= 1024 && unit < UNITS.length - 1) {
    v /= 1024;
    unit++;
  }
  // 1023,96 KB would read "1.024 KB": carry it into the next unit.
  if (Math.round(v * 10) / 10 >= 1024 && unit < UNITS.length - 1) {
    v /= 1024;
    unit++;
  }
  return `${sizeFormat.format(v)} ${UNITS[unit]}`;
}

/** Oldest first (the api's order), ties by id. */
function sortAttachments(list: Attachment[]): Attachment[] {
  return [...list].sort((a, b) => compareInstant(a.created_at, b.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** GET /api/items/{id}/attachments. */
export async function fetchAttachments(itemId: string, signal?: AbortSignal): Promise<Attachment[]> {
  const d = await apiFetch<{ attachments: Attachment[] | null }>(`/api/items/${encodeURIComponent(itemId)}/attachments`, { signal, timeoutMs: 15_000 });
  return d.attachments ?? [];
}

/**
 * A request for the list still in flight may have been answered before this
 * change: its answer would overwrite the change. Ask again (the in-flight
 * request is cancelled).
 */
function refetchIfFetching(qc: QueryClient, itemId: string): void {
  const queryKey = attachmentsQueryKey(itemId);
  // cancelQueries first: invalidate alone joins a first fetch (no data yet) instead of replacing it.
  if (qc.isFetching({ queryKey }) > 0) void qc.cancelQueries({ queryKey }).then(() => qc.invalidateQueries({ queryKey }));
}

function putInCache(qc: QueryClient, a: Attachment): void {
  qc.setQueryData<Attachment[]>(attachmentsQueryKey(a.item_id), (old) => (old && !old.some((x) => x.id === a.id) ? sortAttachments([...old, a]) : old));
  refetchIfFetching(qc, a.item_id);
}

function dropFromCache(qc: QueryClient, itemId: string, id: string): void {
  qc.setQueryData<Attachment[]>(attachmentsQueryKey(itemId), (old) => (old && old.some((x) => x.id === id) ? old.filter((x) => x.id !== id) : old));
  refetchIfFetching(qc, itemId);
}

const noRetry = (err: unknown) => err instanceof ApiError && (err.status === 404 || err.code === "uploads_disabled");

/**
 * The attachments of one task. The list follows that task's attachment.*
 * events (added or dropped from the payload, no refetch) and is asked again
 * after every snapshot (events may have been missed). `sync` is the project's
 * store; without it the list is only fetched.
 */
export function useAttachments(itemId: string, sync?: ProjectSync) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: attachmentsQueryKey(itemId),
    queryFn: ({ signal }) => fetchAttachments(itemId, signal),
    // Events keep the list current only while a panel shows it: a cached copy is shown at once, and asked again.
    staleTime: 0,
    retry: (n, err) => !noRetry(err) && n < 1,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (!sync) return;
    return sync.onApplied((e) => {
      if (e === null) {
        void qc.invalidateQueries({ queryKey: attachmentsQueryKey(itemId) });
        return;
      }
      if (e.type === "attachment.created") {
        const a = (e.payload as { attachment?: Attachment } | null)?.attachment;
        if (a && a.item_id === itemId) putInCache(qc, a);
      } else if (e.type === "attachment.deleted") {
        const p = e.payload as { id?: string; item_id?: string } | null;
        if (p?.item_id === itemId && typeof p.id === "string") dropFromCache(qc, itemId, p.id);
      }
    });
  }, [sync, qc, itemId]);
  useEffect(() => {
    if (q.error instanceof ApiError && q.error.code === "uploads_disabled") markUploadsDisabled();
  }, [q.error]);
  return q;
}

/**
 * POST /api/items/{id}/attachments with the raw file (spec §5.6). Resolves
 * with the stored attachment; rejects with ApiError (the api's code and
 * message; 0 "network" when the connection broke) or an AbortError when
 * `signal` aborts. `onProgress` gets 0–100 while the body is sent.
 */
export function uploadAttachment(itemId: string, file: File, onProgress: (pct: number) => void, signal: AbortSignal): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const done = () => signal.removeEventListener("abort", onAbort);

    xhr.open("POST", `/api/items/${encodeURIComponent(itemId)}/attachments`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    xhr.setRequestHeader("X-Client-Mutation-Id", newMutationId());
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) onProgress(Math.min(100, Math.floor((ev.loaded / ev.total) * 100)));
    };
    xhr.onload = () => {
      done();
      let body: { attachment?: Attachment; error?: { code?: string; message?: string } } | null = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON (a proxy's page): handled below */
      }
      if (xhr.status === 201 && body?.attachment) {
        onProgress(100);
        resolve(body.attachment);
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        reject(new ApiError(xhr.status, "bad_response", "Respons server tidak valid"));
        return;
      }
      const code = body?.error?.code ?? (xhr.status === 413 ? "file_too_large" : "http_error");
      const message = body?.error?.message ?? (xhr.status === 413 ? TOO_LARGE : `Permintaan gagal (${xhr.status})`);
      reject(new ApiError(xhr.status, code, message, body));
    };
    xhr.onerror = () => {
      done();
      reject(new ApiError(0, "network", INTERRUPTED));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException("Aborted", "AbortError"));
    };
    xhr.send(file);
  });
}

/** DELETE /api/attachments/{id}; a 404 means it is gone already (a retry, or someone else). */
export async function deleteAttachment(qc: QueryClient, a: Pick<Attachment, "id" | "item_id">): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await apiFetch<void>(attachmentUrl(a.id), { method: "DELETE", mutationId: newMutationId(), timeoutMs: 15_000 });
  } catch (err) {
    if (!(err instanceof ApiError && err.code === "attachment_not_found")) {
      return { ok: false, message: err instanceof ApiError && err.status !== 0 ? err.message : DELETE_FAILED };
    }
  }
  dropFromCache(qc, a.item_id, a.id);
  return { ok: true };
}

// --- Uploads in flight -------------------------------------------------------

export interface Upload {
  id: string;
  itemId: string;
  file: File;
  /** 0–100 while uploading. */
  pct: number;
  state: "uploading" | "failed";
  /** The api's (or the pre-check's) message when failed. */
  error: string | null;
  /** "Coba lagi" makes sense (not for a file the browser already knows is too big). */
  retryable: boolean;
}

type Entry = Upload & { ctl: AbortController | null };

let uploads: Entry[] = [];
const uploadListeners = new Set<() => void>();
const emptyList: Upload[] = [];
const byItem = new Map<string, Upload[]>();

function publishUploads(next: Entry[]) {
  uploads = next;
  byItem.clear();
  for (const l of uploadListeners) l();
}

function subscribeUploads(l: () => void) {
  uploadListeners.add(l);
  return () => {
    uploadListeners.delete(l);
  };
}

function uploadsOf(itemId: string): Upload[] {
  let list = byItem.get(itemId);
  if (!list) {
    const mine = uploads.filter((u) => u.itemId === itemId);
    list = mine.length === 0 ? emptyList : mine;
    byItem.set(itemId, list);
  }
  return list;
}

function patchUpload(id: string, patch: Partial<Entry>) {
  if (!uploads.some((u) => u.id === id)) return;
  publishUploads(uploads.map((u) => (u.id === id ? { ...u, ...patch } : u)));
}

function removeUpload(id: string) {
  if (uploads.some((u) => u.id === id)) publishUploads(uploads.filter((u) => u.id !== id));
}

let seq = 0;

function run(qc: QueryClient, id: string) {
  const u = uploads.find((x) => x.id === id);
  if (!u) return;
  if (u.file.size > MAX_FILE_BYTES) {
    // Never sent: an early 413 may reach the browser as a connection reset (web-notes).
    patchUpload(id, { state: "failed", error: TOO_LARGE, retryable: false, ctl: null });
    return;
  }
  const held = qc.getQueryData<Attachment[]>(attachmentsQueryKey(u.itemId))?.length ?? 0;
  // Only requests that started: siblings of the same pick that have not run yet (or fail the size check) do not count.
  const busy = uploads.filter((x) => x.itemId === u.itemId && x.ctl !== null && x.id !== id).length;
  if (held + busy >= MAX_PER_ITEM) {
    patchUpload(id, { state: "failed", error: TOO_MANY, retryable: true, ctl: null });
    return;
  }
  const ctl = new AbortController();
  patchUpload(id, { state: "uploading", pct: 0, error: null, ctl });
  uploadAttachment(u.itemId, u.file, (pct) => patchUpload(id, { pct }), ctl.signal).then(
    (a) => {
      putInCache(qc, a);
      removeUpload(id);
    },
    (err: unknown) => {
      if ((err as { name?: string } | null)?.name === "AbortError") {
        removeUpload(id);
        return;
      }
      if (err instanceof ApiError && err.code === "uploads_disabled") markUploadsDisabled();
      const message = err instanceof ApiError ? err.message : INTERRUPTED;
      patchUpload(id, { state: "failed", error: message, retryable: true, ctl: null });
    },
  );
}

/** Starts uploading `files` to the task; returns the ids of the upload rows. */
export function startUploads(qc: QueryClient, itemId: string, files: readonly File[]): string[] {
  const added: Entry[] = files.map((file) => ({ id: `up-${++seq}`, itemId, file, pct: 0, state: "uploading", error: null, retryable: true, ctl: null }));
  if (added.length === 0) return [];
  publishUploads([...uploads, ...added]);
  for (const u of added) run(qc, u.id);
  return added.map((u) => u.id);
}

/** "Batal": aborts the request; the row goes. */
export function cancelUpload(id: string): void {
  const u = uploads.find((x) => x.id === id);
  if (!u) return;
  if (u.ctl) u.ctl.abort();
  else removeUpload(id);
}

/** "Coba lagi" on a failed row. */
export function retryUpload(qc: QueryClient, id: string): void {
  const u = uploads.find((x) => x.id === id);
  if (u?.state === "failed") run(qc, id);
}

/** Closes a failed row. */
export function dismissUpload(id: string): void {
  const u = uploads.find((x) => x.id === id);
  if (u?.state === "failed") removeUpload(id);
}

/** The task's uploads in flight or failed, in the order they started. */
export function useUploads(itemId: string): Upload[] {
  return useSyncExternalStore(
    subscribeUploads,
    () => uploadsOf(itemId),
    () => emptyList,
  );
}

/** Signed out (logout, the login page): every upload in flight is aborted and forgotten. */
export function resetUploads(): void {
  const all = uploads;
  publishUploads([]);
  for (const u of all) u.ctl?.abort();
}

/** Tests: resetUploads, and forget that uploads were off. */
export function resetUploadsForTest(): void {
  resetUploads();
  disabled = false;
  for (const l of disabledListeners) l();
}

// --- Uploads disabled on this server ------------------------------------------

// The api answers 503 uploads_disabled when UPLOAD_DIR is empty (a server
// setting): once seen, the section is hidden for the rest of this page's life.
let disabled = false;
const disabledListeners = new Set<() => void>();

export function markUploadsDisabled(): void {
  if (disabled) return;
  disabled = true;
  for (const l of disabledListeners) l();
}

export function useUploadsDisabled(): boolean {
  return useSyncExternalStore(
    (l) => {
      disabledListeners.add(l);
      return () => {
        disabledListeners.delete(l);
      };
    },
    () => disabled,
    () => false,
  );
}

// --- Paste ---------------------------------------------------------------------

/**
 * The images a paste carries, or none when it carries text too (a copy from
 * a word processor puts a picture of the text beside it: that paste is text).
 */
export function pastedImages(dt: Pick<DataTransfer, "files" | "items" | "getData"> | null | undefined): File[] {
  if (!dt) return [];
  if ((dt.getData("text/plain") ?? "").trim() !== "") return [];
  let files = Array.from(dt.files ?? []);
  if (files.length === 0 && dt.items) {
    files = Array.from(dt.items)
      .filter((it) => it.kind === "file")
      .map((it) => it.getAsFile())
      .filter((f): f is File => f !== null);
  }
  return files.filter((f) => f.type.startsWith("image/"));
}

/** Whether a drag carries files (not text or a link from the page). */
export function dragHasFiles(dt: Pick<DataTransfer, "types"> | null | undefined): boolean {
  return !!dt && Array.from(dt.types ?? []).includes("Files");
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A pasted screenshot arrives as "image.png" every time: name it by the
 * moment it was pasted ("tempel-20261211-143005.png"), keeping a real name.
 */
export function pastedFile(file: File, now: Date = new Date()): File {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
  const ext = file.type.split("/")[1]?.replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return new File([file], `tempel-${stamp}.${ext}`, { type: file.type, lastModified: file.lastModified });
}

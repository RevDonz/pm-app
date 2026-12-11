"use client";

import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import type { Module } from "@/lib/types";

// REST around the modules (spec §5.8). The modules themselves live in the
// project store (snapshot + module.* events); writes rely on that echo (no
// ConfirmedDTO case, web-notes "From T24"). Their progress is the modules part
// of GET /progress (components/cycles/useCycleData useCycleProgress), which
// goes stale with item.* and module.* events (useCycleInvalidation).

const TIMEOUT_MS = 15_000;

export interface ModuleBody {
  name?: string;
  description?: string | null;
  lead_user_id?: string | null;
  start_date?: string | null;
  target_date?: string | null;
}

export function createModule(projectId: string, body: ModuleBody): Promise<Module> {
  return apiFetch<Module>(`/api/projects/${encodeURIComponent(projectId)}/modules`, { method: "POST", mutationId: newMutationId(), timeoutMs: TIMEOUT_MS, json: body });
}

export function patchModule(id: string, body: ModuleBody): Promise<Module> {
  return apiFetch<Module>(`/api/modules/${encodeURIComponent(id)}`, { method: "PATCH", mutationId: newMutationId(), timeoutMs: TIMEOUT_MS, json: body });
}

/** DELETE; a 404 means a retried delete already went through (like the cycles). */
export async function deleteModule(id: string, mutationId: string): Promise<void> {
  try {
    await apiFetch<void>(`/api/modules/${encodeURIComponent(id)}`, { method: "DELETE", mutationId, timeoutMs: TIMEOUT_MS });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return;
    throw err;
  }
}

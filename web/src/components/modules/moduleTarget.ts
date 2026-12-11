import type { AddTarget } from "@/components/cycles/AddTasksDialog";
import { withModule } from "@/lib/modules";
import type { SyncState } from "@/lib/sync/ProjectSync";
import type { Module } from "@/lib/types";

/**
 * Tambah task on a module's page: a PATCH with the task's full module_ids
 * plus this module, read from the store when it is sent. Ids of modules the
 * store no longer knows (deleted meanwhile) are dropped: the api would refuse
 * them as newly added.
 */
export function moduleAddTarget(mod: Pick<Module, "id" | "name">, getState: () => Pick<SyncState, "items" | "modules">): AddTarget {
  return {
    name: mod.name,
    has: (it) => !!it.module_ids?.includes(mod.id),
    change: (id) => {
      const st = getState();
      const cur = st.items.get(id)?.module_ids?.filter((x) => st.modules.has(x));
      return { module_ids: withModule(cur, mod.id) };
    },
    allIn: "Semua task di papan sudah ada di modul ini.",
  };
}

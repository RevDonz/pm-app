import { ArrowUp, Flame } from "lucide-react";
import { PRIORITY_LABEL } from "@/lib/board";
import type { Priority } from "@/lib/types";
import { Chip } from "@/components/ui/Chip";

/** Priority label with an icon (emoji are for types and columns only). `all` also shows low and medium. */
export function PriorityChip({ priority, all = false }: { priority: Priority; all?: boolean }) {
  if (priority === "urgent")
    return (
      <Chip tone="bug" data-meta="priority">
        <Flame aria-hidden className="size-3" />
        {PRIORITY_LABEL.urgent}
      </Chip>
    );
  if (priority === "high")
    return (
      <Chip tone="high" data-meta="priority">
        <ArrowUp aria-hidden className="size-3" />
        {PRIORITY_LABEL.high}
      </Chip>
    );
  return all && priority !== "none" ? <Chip data-meta="priority">{PRIORITY_LABEL[priority]}</Chip> : null;
}

import { useState } from "react";
import { t } from "@/i18n";

// Ported from registry.html's wireBulkDelete -- row checkboxes + "select all" (visible rows
// only) + a "delete selected" button that best-effort deletes each one (one failure doesn't
// block the rest) and reports how many succeeded/failed.
export function useBulkSelection() {
  const [selected, setSelected] = useState<Set<string>>(new Set());

  function toggle(id: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function selectAll(ids: string[], checked: boolean) {
    setSelected(checked ? new Set(ids) : new Set());
  }

  function clear() {
    setSelected(new Set());
  }

  return { selected, toggle, selectAll, clear };
}

export async function bulkDelete(
  ids: string[],
  deleteOne: (id: string) => Promise<unknown>,
): Promise<{ message: string; failed: number }> {
  let ok = 0;
  let fail = 0;
  for (const id of ids) {
    try {
      await deleteOne(id);
      ok++;
    } catch {
      fail++;
    }
  }
  return { message: `${t("registry.bulkResult", { ok })}${fail ? ` ${t("registry.bulkFailed", { n: fail })}` : ""}`, failed: fail };
}

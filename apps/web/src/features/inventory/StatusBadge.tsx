import type { ItemStatus } from "@/lib/inventory";
import { STATUS_TONE } from "./ui";
import { t } from "@/i18n";

export function StatusBadge({ status, overdue }: { status: ItemStatus; overdue?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${STATUS_TONE[status]}`}>{t(`inventory.status.${status}`)}</span>
      {overdue && <span className="rounded-full bg-red-500/15 px-2 py-0.5 text-xs font-medium whitespace-nowrap text-red-700 dark:text-red-300">{t("inventory.overdue")}</span>}
    </span>
  );
}

import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { markNotificationsRead, notificationsQuery } from "@/lib/alerts";
import { fmtDateTime, t } from "@/i18n";

const DOT: Record<string, string> = { critical: "bg-destructive", warning: "bg-amber-500", info: "bg-sky-500" };

// In-platform notifications (alerts.notifications; DECISIONS.md D21), polled every 30s.
export function NotificationsBell() {
  const { data } = useQuery(notificationsQuery);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const unread = data?.unread ?? 0;
  const refresh = () => queryClient.invalidateQueries({ queryKey: notificationsQuery.queryKey });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" className="relative" title={t("notifications.title")}>
            <Bell />
            {unread > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-white">
                {unread > 99 ? "99+" : unread}
              </span>
            )}
            <span className="sr-only">{t("notifications.title")}</span>
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-80 p-0">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-sm font-semibold">{t("notifications.title")}</span>
          {unread > 0 && (
            <button type="button" className="text-xs text-primary hover:underline" onClick={() => void markNotificationsRead().then(refresh)}>
              {t("notifications.markAll")}
            </button>
          )}
        </div>
        <div className="max-h-96 overflow-y-auto">
          {!data?.items.length && <p className="px-3 py-6 text-center text-sm text-muted-foreground">{t("notifications.empty")}</p>}
          {data?.items.map((n) => (
            <DropdownMenuItem
              key={n.id}
              className={`flex items-start gap-2 rounded-none border-b px-3 py-2 last:border-0 ${n.readAt ? "opacity-70" : ""}`}
              onClick={() => {
                void markNotificationsRead([n.id]).then(refresh);
                if (n.link) void navigate({ to: n.link });
              }}
            >
              <span className={`mt-1.5 size-2 shrink-0 rounded-full ${n.readAt ? "bg-muted-foreground/30" : (DOT[n.severity] ?? "bg-primary")}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{n.title}</span>
                <span className="line-clamp-2 block text-xs text-muted-foreground">{n.body}</span>
                <span className="block text-[11px] text-muted-foreground">{fmtDateTime(n.createdAt)} · {n.org}</span>
              </span>
            </DropdownMenuItem>
          ))}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

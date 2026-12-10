import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

// One collapsible item (a native <details>): the header shows a title and a short summary (counts,
// status) so a closed item still says what is inside. `remember` keeps the open/closed state per
// viewer in this browser (a convenience only -- storage may be unavailable, then it starts closed).

const read = (key: string): boolean | null => {
  try {
    const v = localStorage.getItem(`zc8:acc:${key}`);
    return v === null ? null : v === "1";
  } catch {
    return null;
  }
};
const write = (key: string, open: boolean) => {
  try {
    localStorage.setItem(`zc8:acc:${key}`, open ? "1" : "0");
  } catch {
    /* storage unavailable: nothing to remember */
  }
};

export function AccordionItem({
  title,
  meta,
  badge,
  children,
  defaultOpen = false,
  remember,
  className,
  variant = "card",
}: {
  title: ReactNode;
  meta?: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  remember?: string;
  className?: string;
  variant?: "card" | "inner";
}) {
  const [open, setOpen] = useState(() => (remember ? (read(remember) ?? defaultOpen) : defaultOpen));
  return (
    <details
      open={open}
      onToggle={(e) => {
        const o = (e.currentTarget as HTMLDetailsElement).open;
        if (o !== open) {
          setOpen(o);
          if (remember) write(remember, o);
        }
      }}
      className={cn("group", variant === "card" ? "rounded-xl border bg-card shadow-xs" : "rounded-lg border", className)}
    >
      <summary className={cn("flex cursor-pointer list-none items-center gap-2 select-none [&::-webkit-details-marker]:hidden", variant === "card" ? "px-4 py-3" : "px-3 py-2")}>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
        <span className={cn("min-w-0", variant === "card" ? "font-semibold" : "font-medium text-sm")}>{title}</span>
        {badge}
        <span className="flex-1" />
        {meta && <span className="min-w-0 truncate text-right text-xs text-muted-foreground">{meta}</span>}
      </summary>
      {/* rendered only while open: closed items fetch nothing */}
      {open && <div className={cn("border-t", variant === "card" ? "p-4" : "p-3")}>{children}</div>}
    </details>
  );
}

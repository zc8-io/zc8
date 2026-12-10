import type { ReactNode } from "react";
import { Link, type LinkProps } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import { ChevronRight } from "lucide-react";

// Card grid used by the public org/team home pages: a titled section of tiles.
export function TileSection({ title, count, children, empty }: { title: string; count?: number; children: ReactNode; empty?: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 flex items-baseline gap-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
        {count !== undefined && <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium normal-case tracking-normal">{count}</span>}
      </h2>
      {empty ?? <div className="grid gap-3 sm:grid-cols-2">{children}</div>}
    </section>
  );
}

const tileClass = "group flex items-center gap-3 rounded-xl border bg-card p-4 text-card-foreground shadow-xs transition-colors";

function TileBody({ icon: Icon, title, subtitle, muted }: { icon: LucideIcon; title: string; subtitle?: string; muted?: boolean }) {
  return (
    <>
      <span className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${muted ? "bg-muted text-muted-foreground" : "bg-accent text-accent-foreground"}`}>
        <Icon className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block truncate font-medium ${muted ? "text-muted-foreground" : ""}`}>{title}</span>
        {subtitle && <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>}
      </span>
    </>
  );
}

export function LinkTile({ icon, title, subtitle, ...link }: { icon: LucideIcon; title: string; subtitle?: string } & LinkProps & { target?: string }) {
  return (
    <Link {...link} className={`${tileClass} hover:border-primary/40 hover:bg-accent/40`}>
      <TileBody icon={icon} title={title} subtitle={subtitle} />
      <ChevronRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

// An app the viewer can't open (signed out / not a member): listed, not linked.
export function StaticTile({ icon, title, subtitle }: { icon: LucideIcon; title: string; subtitle?: string }) {
  return (
    <div className={tileClass}>
      <TileBody icon={icon} title={title} subtitle={subtitle} muted />
    </div>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-dashed bg-card/50 p-4 text-sm text-muted-foreground">{children}</div>;
}

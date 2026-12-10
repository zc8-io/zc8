import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebarNav } from "@/components/AppSidebarNav";

// Wraps every page that shows the org/team/app side nav (the root landing page and everything
// under /$org) -- NOT used by the login page or the kiosk player (/d), which stay
// full-bleed with zero chrome. SidebarProvider owns the open/collapsed state (persisted via
// its own cookie) and the mobile-vs-rail switch (src/hooks/use-mobile.ts); Header lives inside
// SidebarInset so its <SidebarTrigger/> has access to that context.
export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <SidebarProvider>
      <AppSidebarNav />
      <SidebarInset>{children}</SidebarInset>
    </SidebarProvider>
  );
}

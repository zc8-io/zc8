import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { createRootRouteWithContext, HeadContent, Outlet } from "@tanstack/react-router";
import { brandText, setPlatformBrand } from "@/lib/brand";

// No <html>/<body> here -- those live as static tags in index.html now (the
// Vite SPA entry point), unlike Next's root layout which rendered them
// itself. HeadContent renders whatever the active route's own `head` option
// declares (see routes/$org/telemetry/route.tsx), overriding index.html's static
// <title> once React mounts -- same two-layer pattern Next's generateMetadata
// had (a static fallback for crawlers/pre-hydration, then dynamic per-route).
//
// WithContext<{ queryClient }>: lets any route's loader call
// context.queryClient.ensureQueryData(...) -- the TanStack Router equivalent
// of what the old Next Server Components did by just awaiting a fetch
// directly in the page component (see src/routes/$org/reports.tsx).
export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  // White label (D41): pages outside an org say zc8; /$org's beforeLoad (runs after this one) sets the brand.
  beforeLoad: () => setPlatformBrand(null),
  component: RootComponent,
});

// Routes write "{page} | zc8" titles; under a white-labeled org the brand takes zc8's place.
function useBrandedTitle() {
  useEffect(() => {
    const fix = () => {
      const branded = brandText(document.title);
      if (branded !== document.title) document.title = branded;
    };
    fix();
    const el = document.querySelector("title");
    if (!el) return;
    const obs = new MutationObserver(fix);
    obs.observe(el, { childList: true, characterData: true, subtree: true });
    return () => obs.disconnect();
  }, []);
}

function RootComponent() {
  useBrandedTitle();
  return (
    <>
      <HeadContent />
      <Outlet />
    </>
  );
}

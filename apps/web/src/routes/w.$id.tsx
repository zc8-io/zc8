import { useEffect, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { API_URL, apiFetch } from "@/lib/api";
import { t } from "@/i18n";

// An inventory label's QR link: /w/{item id, 32 hex}. Signs the viewer in, asks the API which org the
// item is in (only if the viewer may see it), and opens it there (DECISIONS.md D39).
export const Route = createFileRoute("/w/$id")({
  component: ResolveItem,
});

function ResolveItem() {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const [state, setState] = useState<"loading" | "missing" | "error">("loading");
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch(`${API_URL}/api/inventory/resolve/${encodeURIComponent(id.toLowerCase())}`);
        if (cancelled) return;
        if (res.status === 401) {
          void navigate({ to: "/login", search: { redirect: window.location.href }, replace: true });
          return;
        }
        if (!res.ok) {
          setState(res.status === 404 ? "missing" : "error");
          return;
        }
        const r = (await res.json()) as { org: string; id: string };
        void navigate({ to: "/$org/inventory", params: { org: r.org }, search: { item: r.id }, replace: true });
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, navigate]);
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="text-4xl">📦</p>
      <h1 className="text-lg font-semibold">{state === "loading" ? t("inventory.resolve.loading") : state === "missing" ? t("inventory.resolve.missing") : t("inventory.resolve.error")}</h1>
      {state !== "loading" && (
        <Link to="/" className="text-sm font-medium text-primary hover:underline">
          zc8
        </Link>
      )}
    </main>
  );
}

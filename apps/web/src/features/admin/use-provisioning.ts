import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { orgDevicesQuery } from "@/lib/admin-api";

// Provisioning state for the Devices table (DevicesAdmin.tsx's Provisioning* components).
export function useProvisioning(org: string, enabled: boolean) {
  const query = useQuery({ ...orgDevicesQuery(org), enabled });
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<{ device: string; token: string } | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-admin", org] }),
  });
  const byId = useMemo(() => new Map((query.data?.devices ?? []).map((d) => [d.id, d])), [query.data]);
  return { enabled, data: query.data, byId, error, token, setToken, run, base: `/api/orgs/${org}/devices` };
}
export type Provisioning = ReturnType<typeof useProvisioning>;


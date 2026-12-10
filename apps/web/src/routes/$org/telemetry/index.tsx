import { createFileRoute } from "@tanstack/react-router";
import { TelemetryDashboard } from "@/features/can2/components/TelemetryDashboard";

export const Route = createFileRoute("/$org/telemetry/")({
  component: Can2Page,
});

function Can2Page() {
  return <TelemetryDashboard />;
}

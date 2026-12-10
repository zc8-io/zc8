import { createFileRoute } from "@tanstack/react-router";
import { DjiPilotPage } from "@/features/drones/DjiPilotPage";

// What DJI Pilot 2 opens as its third-party cloud (Cloud Services > Open Platform): pair the
// controller with a code from zc8's Drones app (DECISIONS.md D54). Public: Pilot 2 has no session.
export const Route = createFileRoute("/dji")({
  component: DjiPilotPage,
  head: () => ({ meta: [{ title: "zc8 · DJI Pilot 2" }] }),
});

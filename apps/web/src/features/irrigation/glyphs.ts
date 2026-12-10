import type { LucideIcon } from "lucide-react";
import { CircleDot, CloudSun, Container, Droplet, Gauge, Sprout, Waves, Workflow, Zap } from "lucide-react";
import type { ElementKind, Pt } from "@/lib/irrigation";

// Icons and colors of the irrigation layout (DECISIONS.md D51), shared by the canvas and the panels.
export const KIND_ICON: Record<ElementKind, LucideIcon> = {
  sprinkler: Sprout,
  valve: Workflow,
  pump: Zap,
  tank: Container,
  source: Waves,
  soil: CircleDot,
  hydrometer: Droplet,
  pressure: Gauge,
  weather: CloudSun,
};
export const KIND_COLOR: Record<ElementKind, string> = {
  sprinkler: "#0284c7",
  valve: "#64748b",
  pump: "#7c3aed",
  tank: "#0891b2",
  source: "#1d4ed8",
  soil: "#a16207",
  hydrometer: "#0369a1",
  pressure: "#be185d",
  weather: "#ca8a04",
};
export const STATUS_COLOR = { dry: "#dc2626", ok: "#16a34a", wet: "#2563eb", unknown: "#64748b" } as const;

export type Hit = { kind: "element" | "pipe" | "zone" | "vertex" | "canvas"; id?: string; index?: number; at: Pt };


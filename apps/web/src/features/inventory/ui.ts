import type { ItemStatus } from "@/lib/inventory";

// Shared, non-component bits of the Warehouse UI (kept apart for React fast refresh).
export const STATUS_TONE: Record<ItemStatus, string> = {
  in_stock: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  in_use: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  installed: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  maintenance: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  lost: "bg-red-500/15 text-red-700 dark:text-red-300",
  retired: "bg-muted text-muted-foreground",
};

// The browser's BarcodeDetector (Chrome/Edge/Android; not Safari/Firefox yet).
type Detector = { detect: (src: CanvasImageSource) => Promise<{ rawValue: string }[]> };
export const BarcodeCtor = typeof window !== "undefined" ? (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector : undefined;
export const cameraScanSupported = !!BarcodeCtor && typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

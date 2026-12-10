import { useMemo } from "react";
import { encodeQr, qrPath } from "@/lib/qr";

// QR code as one SVG path (lib/qr.ts) -- crisp at any size, printed or on a TV.
export function QrCode({ value, className, title }: { value: string; className?: string; title?: string }) {
  const { d, size } = useMemo(() => qrPath(encodeQr(value, "M")), [value]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className={className} role="img" aria-label={title ?? value} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

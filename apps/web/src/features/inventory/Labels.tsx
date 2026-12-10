import { createPortal } from "react-dom";
import { QrCode } from "@/components/QrCode";
import { itemLink, type Item } from "@/lib/inventory";

export { QrCode };

// One label: QR (the item's platform link), the org's inventory number large, the name, the short id.
export function ItemLabel({ item, orgName }: { item: Pick<Item, "id" | "code" | "name">; orgName: string }) {
  return (
    <div className="wh-label">
      <QrCode value={itemLink(item.id)} className="wh-label-qr" />
      <div className="wh-label-text">
        <div className="wh-label-org">{orgName}</div>
        <div className="wh-label-code">{item.code}</div>
        <div className="wh-label-name">{item.name}</div>
        <div className="wh-label-id">{item.id.replaceAll("-", "").slice(0, 12)}…</div>
      </div>
    </div>
  );
}

// Printable label sheet: rendered into <body>, shown only when printing (everything else hidden).
// A4, 3 × 7 labels of 63.5 × 38.1 mm (the common "21 per sheet" stock).
export function PrintSheet({ items, orgName }: { items: Pick<Item, "id" | "code" | "name">[]; orgName: string }) {
  return createPortal(
    <div className="wh-print">
      <style>{`
        .wh-print { display: none; }
        @media print {
          @page { size: A4; margin: 15mm 7mm; }
          body > *:not(.wh-print) { display: none !important; }
          .wh-print { display: grid !important; grid-template-columns: repeat(3, 63.5mm); grid-auto-rows: 38.1mm; column-gap: 2.5mm; color: #000; background: #fff; }
        }
        .wh-label { display: flex; align-items: center; gap: 2.5mm; padding: 2mm 2.5mm; overflow: hidden; break-inside: avoid; font-family: ui-sans-serif, system-ui, sans-serif; }
        .wh-label-qr { width: 30mm; height: 30mm; flex: none; }
        .wh-label-text { min-width: 0; display: grid; gap: 0.6mm; }
        .wh-label-org { font-size: 6.5pt; text-transform: uppercase; letter-spacing: .04em; }
        .wh-label-code { font: 700 12pt ui-monospace, SFMono-Regular, Menlo, monospace; }
        .wh-label-name { font-size: 7.5pt; line-height: 1.15; max-height: 3.5em; overflow: hidden; }
        .wh-label-id { font: 6pt ui-monospace, Menlo, monospace; color: #444; }
      `}</style>
      {items.map((it) => (
        <ItemLabel key={it.id} item={it} orgName={orgName} />
      ))}
    </div>,
    document.body,
  );
}

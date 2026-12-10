import type { Asset } from "@zc8/assets/types";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

interface Props {
  assets: Asset[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

/** Assets que ainda não têm coordenadas em lib/assets/locations.ts. */
export function UnplacedList({ assets, selectedId, onSelect }: Props) {
  if (assets.length === 0) return null;
  return (
    <details className="absolute bottom-10 left-3 z-10 w-64 rounded-xl bg-white/95 p-3 text-sm shadow-lg">
      <summary className="cursor-pointer font-semibold text-gray-700">
        {t("maps.unplaced", { n: assets.length })}
      </summary>
      <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto">
        {assets.map((a) => (
          <li key={a.id}>
            <button
              onClick={() => onSelect(a.id)}
              className={cn(
                "w-full rounded-md px-2 py-1 text-left hover:bg-gray-100",
                a.id === selectedId && "bg-gray-100 font-medium"
              )}
            >
              {a.name}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

import { Languages } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { LOCALES, locale, setLocale, t } from "@/i18n";

// UI language (src/i18n). Picking one stores it in this browser and reloads.
export function LocaleToggle() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" title={t("common.language")}>
            <Languages />
            <span className="sr-only">{t("common.language")}</span>
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        {LOCALES.map((l) => (
          <DropdownMenuItem key={l.code} data-active={locale === l.code} onClick={() => l.code !== locale && setLocale(l.code)}>
            {l.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

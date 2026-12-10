import { format } from "date-fns"
import { ChevronDownIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {Dispatch, SetStateAction} from "react"
import { enUS, ptBR } from "react-day-picker/locale"
import { locale, t } from "@/i18n";

// Calendar/date format follow the UI language (src/i18n).
const dayLocale = locale === "pt-BR" ? ptBR : enUS

export function DatePicker({date, setDate} : {date : Date | undefined, setDate : Dispatch<SetStateAction<Date | undefined>>}) {
  return (
    <Popover>
      {/* @base-ui/react uses a `render` prop instead of radix's asChild+children
          convention - it clones the given element and merges the trigger's own
          props (onClick, aria-*, ...) into it instead of wrapping it. */}
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            data-empty={!date}
            className="w-[212px] justify-between text-left font-normal data-[empty=true]:text-muted-foreground"
          />
        }
      >
        {date ? format(date, "PPP", { locale: dayLocale }) : <span>{t("reports.pickDate")}</span>}
        <ChevronDownIcon />
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="single"
          selected={date}
          captionLayout="dropdown"
          onSelect={setDate}
          defaultMonth={date}
          locale={dayLocale}
        />
      </PopoverContent>
    </Popover>
  )
}

import { useEffect, useState } from "react";
import { metricOf, spaceValue, type Live, type Overview, type PcState, type Place } from "@/lib/buildings";
import { fmtTime, t } from "@/i18n";

// Small pieces the Smart Buildings schedule, software search and room page share (D42).
const pad = (n: number) => String(n).padStart(2, "0");
export const dateInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const timeInput = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const parseDate = (s: string | undefined) => {
  const m = s && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined;
};

export function useNow(ms = 60_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(h);
  }, [ms]);
  return now;
}

// a space (room, zone, outdoor area -- D94) that takes bookings, or one this caller manages
export const bookable = (s: Place) => s.space && (s.booking !== "off" || s.canManageBookings);

export const PC_DOT: Record<PcState, string> = {
  free: "bg-emerald-500",
  inUse: "bg-amber-500",
  offline: "bg-muted-foreground/40",
  unknown: "bg-muted-foreground/40",
};

// Is the room taken now: a confirmed booking, else its occupancy sensor (people / occupied).
export function roomNow(ov: Overview, live: Live | undefined, spaceId: string, booking: { title: string; endsAt: string } | null | undefined) {
  if (booking)
    return {
      busy: true,
      text: t("buildings.sw.bookedUntil", {
        title: booking.title,
        time: fmtTime(booking.endsAt, { hour: "2-digit", minute: "2-digit" }),
      }),
    };
  const occ = spaceValue(spaceId, metricOf("occupied"), ov.places, ov.devices, live);
  const people = spaceValue(spaceId, metricOf("people"), ov.places, ov.devices, live);
  if ((people ?? 0) > 0)
    return {
      busy: true,
      text: t("buildings.sw.peopleNow", { n: Math.round(people!) }),
    };
  if (occ !== undefined) return occ > 0 ? { busy: true, text: t("buildings.sw.occupiedNow") } : { busy: false, text: t("buildings.sw.freeNow") };
  return { busy: false, text: t("buildings.sw.noBooking") };
}

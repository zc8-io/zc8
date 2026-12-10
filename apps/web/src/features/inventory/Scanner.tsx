import { useEffect, useRef, useState } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { t } from "@/i18n";
import { BarcodeCtor } from "./ui";

// Camera scanning with the browser's BarcodeDetector (Chrome/Edge/Android; not Safari/Firefox yet).
// Without it, USB/Bluetooth scanners and RFID readers in keyboard mode type into the search box,
// which does the same lookup -- so this is a convenience, never the only way in.

export function Scanner({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(onCode);
  useEffect(() => {
    done.current = onCode;
  });

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0;
    let stopped = false;
    const detector = new BarcodeCtor!({ formats: ["qr_code", "code_128", "code_39", "ean_13", "data_matrix"] });
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (stopped || !video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const tick = async () => {
          if (stopped || !video.current) return;
          try {
            const [hit] = await detector.detect(video.current);
            if (hit?.rawValue) {
              stopped = true;
              done.current(hit.rawValue);
              return;
            }
          } catch {
            /* frame not ready */
          }
          raf = window.setTimeout(() => void tick(), 200);
        };
        void tick();
      } catch (err) {
        setError((err as Error).name === "NotAllowedError" ? t("inventory.scan.denied") : (err as Error).message);
      }
    })();
    return () => {
      stopped = true;
      window.clearTimeout(raf);
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, []);

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("inventory.scan.title")}</SheetTitle>
          <SheetDescription>{t("inventory.scan.desc")}</SheetDescription>
        </SheetHeader>
        <div className="px-4">
          {error ? (
            <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">{error}</p>
          ) : (
            <div className="relative overflow-hidden rounded-xl bg-black">
              <video ref={video} muted playsInline className="aspect-square w-full object-cover" />
              <div className="pointer-events-none absolute inset-[18%] rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,.35)]" />
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

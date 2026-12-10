import * as React from "react"

// 1024 (lg), not shadcn's stock 768 (md): below this, the sidebar is the Sheet overlay the
// user can fully open/close; at lg and up it's the persistent icon-collapsible rail that's
// always at least icon-width -- "only in mobile and medium screens can you close it [the side
// nav] all the way" per the explicit UX call.
const MOBILE_BREAKPOINT = 1024

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined)

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    }
    mql.addEventListener("change", onChange)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial read of a browser-only value (window.innerWidth), no React state to derive it from
    setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return !!isMobile
}

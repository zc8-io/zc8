// How an independently loaded part of a page (a dashboard card, a map layer) recovers from a
// failure: one immediate retry, then it refetches itself every 30 s until it loads, while the card
// or layer shows a reload button for just that part (components/dashboard/PartState.tsx,
// features/maps/LayerPanel.tsx). Never a page reload.
export const PART_RETRY = { retry: 1 } as const;
export const everyOrRetry = (ms: number | false) => (q: { state: { status: string } }) => (q.state.status === "error" ? 30_000 : ms);

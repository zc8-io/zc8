# My zc8 app

A stand-alone web app over your organization's zc8 data: devices, newest values, the last 24 hours and live
readings. It has no sign-in of its own: it reads with a **publishable key**, which zc8 limits to the devices and
web addresses (origins) you choose, read-only.

## Run it

1. In zc8: **Administration › Developers › New publishable key** -- pick the devices, add `http://localhost:5173`
   (and later your app's real address) as origins.
2. `cp .env.example .env` and set `VITE_ZC8_URL` (your zc8 address) and `VITE_ZC8_KEY` (the `zpk1_...` key).
   A downloaded template already has its `.env`.
3. `pnpm install && pnpm dev` -- open http://localhost:5173

## What's inside

- `src/zc8.ts` -- the zc8 SDK (`@zc8/sdk`, Apache-2.0): `devices()`, `sensorTypes()` (SI units), `latest()`,
  `series()`, `live()`. Servers and notebooks use a **secret key** instead (`secretKey: "zk1_..."`, never in a
  browser), which can also run SQL over the data lake (`sql()`, `download()`) and get video play links (`play()`).
- `src/App.tsx` -- the page. Change anything.

Publish it anywhere that serves static files (`pnpm build` -> `dist/`), then add that address to the key's origins.

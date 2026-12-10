import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import path from "node:path";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

// /docs in development: send the browser to the docs dev server (apps/docs: pnpm dev, :4321) instead of
// proxying it. Astro's dev pages load their scripts and styles from root paths (/@id, /@fs, /src) that this
// Vite server answers itself, so a proxied docs page renders but none of its scripts run (language and
// theme menus, search, "On this page"). Production serves the built docs from the web image (D67).
function docsDevRedirect(): Plugin {
  return {
    name: "docs-dev-redirect",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !/^\/docs(\/|\?|$)/.test(req.url)) return next();
        const host = (req.headers.host ?? "localhost").replace(/:\d+$/, "");
        const base = process.env.DOCS_DEV_URL ?? `http://${host}:4321`;
        res.statusCode = 302;
        res.setHeader("Location", base.replace(/\/$/, "") + req.url);
        res.end();
      });
    },
  };
}

// zc8's version (D87), shown next to the logo: ZC8_VERSION at a release build (docker-bake VERSION), else the repo's
// VERSION file + "-dev".
function zc8Version(): string {
  const env = process.env.ZC8_VERSION;
  if (env && env !== "dev") return env.replace(/^v/, "");
  try {
    return `${readFileSync(path.resolve(import.meta.dirname, "../../VERSION"), "utf8").trim()}-dev`;
  } catch {
    return "dev";
  }
}

export default defineConfig({
  define: { __ZC8_VERSION__: JSON.stringify(zc8Version()) },
  // tanstackRouter before react: it needs to generate/transform route files
  // before the React plugin's JSX transform runs over them.
  plugins: [tanstackRouter({ target: "react", autoCodeSplitting: true }), react(), tailwindcss(), docsDevRedirect()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    port: 3000,
    // Opened from another device on the LAN (e.g. a phone at http://192.168.0.229:3000, a camera share
    // link), the SPA calls the API on its own origin (lib/host.ts): forward /api and /nats to the local
    // edge, as the edge itself does in production. On localhost nothing changes (VITE_API_URL is used).
    host: true,
    proxy: {
      "/api": { target: process.env.DEV_EDGE_URL ?? "http://localhost", changeOrigin: false },
      "/nats": { target: (process.env.DEV_EDGE_URL ?? "http://localhost").replace(/^http/, "ws"), ws: true },
    },
  },
});

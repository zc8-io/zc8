// zc8 public documentation (DECISIONS.md D67): Astro + Starlight, React for interactive parts.
// Served at {PUBLIC_URL}/docs: built into the web image (apps/web/Dockerfile) under /docs, so the edge
// and the Kubernetes ingress need no extra route. Everything here is public: no hostnames, IPs, user
// names or secrets of a real installation -- those stay in the repo's private runbooks (docs/new).
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import react from "@astrojs/react";
import { unified } from "@astrojs/markdown-remark";
import remarkServedFiles from "./src/plugins/remark-served-files.mjs";

export default defineConfig({
  // Canonical address of every copy (search engines index zc8.io/docs once, D68).
  site: process.env.DOCS_SITE ?? "https://zc8.io",
  base: "/docs",
  trailingSlash: "ignore",
  // ```lang file=<path>``` blocks show public/files/<path>, the file served at /docs/files/<path> (D69)
  markdown: { processor: unified({ remarkPlugins: [remarkServedFiles] }) },
  integrations: [
    starlight({
      title: "zc8 docs",
      description: "Install, run and operate zc8: local development, Docker Compose and Kubernetes.",
      // English is the source (src/content/docs); Brazilian Portuguese mirrors it under pt-br/ with the same
      // file names. A page missing in pt-br shows the English one with a notice.
      favicon: "/favicon.ico",
      defaultLocale: "root",
      locales: {
        root: { label: "English", lang: "en" },
        "pt-br": { label: "Português (Brasil)", lang: "pt-BR" },
      },
      lastUpdated: false,
      pagination: true,
      customCss: ["@fontsource-variable/inter", "./src/styles/custom.css"],
      // Tailwind-docs look (D70): title with its section, version badge top right, content centred between the
      // navigation and "On this page"
      components: {
        PageTitle: "./src/components/starlight/PageTitle.astro",
        // the version next to the logo (D87; was a badge top right)
        SiteTitle: "./src/components/starlight/SiteTitle.astro",
        TwoColumnContent: "./src/components/starlight/TwoColumnContent.astro",
      },
      // code blocks dark in both themes, like Tailwind's
      expressiveCode: {
        themes: ["github-dark-default"],
        styleOverrides: { borderRadius: "0.75rem", codeFontSize: "0.8125rem", codeLineHeight: "1.7" },
      },
      sidebar: [
        { label: "Start here", translations: { "pt-BR": "Comece aqui" }, items: ["start/overview", "start/environments"] },
        {
          // D87: block diagrams of the core and the integrations
          label: "How it works",
          translations: { "pt-BR": "Como funciona" },
          items: ["how/platform", "how/data", "how/access", "how/devices", "how/agents", "how/integrations"],
        },
        {
          label: "Apps",
          translations: { "pt-BR": "Apps" },
          items: ["apps/overview", "apps/data", "apps/campus", "apps/video", "apps/labs", "apps/administration"],
        },
        { label: "Local development", translations: { "pt-BR": "Desenvolvimento local" }, items: ["development/local", "development/workflow"] },
        {
          label: "Production",
          translations: { "pt-BR": "Produção" },
          items: ["production/overview", "production/docker-compose", "production/going-live", "production/releases"],
        },
        {
          label: "Kubernetes",
          translations: { "pt-BR": "Kubernetes" },
          items: [
            "production/kubernetes/overview",
            "production/kubernetes/site-values",
            "production/kubernetes/platform-setup",
            "production/kubernetes/admin-host",
            "production/kubernetes/storage",
            {
              label: "PostgreSQL",
              collapsed: true,
              items: ["production/kubernetes/postgres", "production/kubernetes/postgres-setup-guide"],
            },
            "production/kubernetes/monitoring",
            {
              label: "NATS",
              collapsed: true,
              items: ["production/kubernetes/nats", "production/kubernetes/nats-ingest-changes", "production/kubernetes/nats-agents-sites"],
            },
            "production/kubernetes/zc8",
            "production/kubernetes/media",
            {
              label: "Backups",
              translations: { "pt-BR": "Backups" },
              collapsed: true,
              items: ["production/kubernetes/backups", "production/kubernetes/backups-offsite"],
            },
          ],
        },
        {
          label: "Engineering",
          translations: { "pt-BR": "Engenharia" },
          collapsed: true,
          items: [
            "engineering/architecture",
            "engineering/decisions",
            "engineering/nats-design",
            "engineering/nats-changes",
            "engineering/influxdb",
            "engineering/lake",
            "engineering/sites",
            "engineering/media-gateways",
            "engineering/ev-ocpp",
            "engineering/testbench-agent",
            "engineering/weblab-firmware",
          ],
        },
        { label: "Reference", translations: { "pt-BR": "Referência" }, items: ["reference/configuration", "reference/versions", "reference/files"] },
      ],
    }),
    react(),
  ],
});

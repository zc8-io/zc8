// The "How it works" block diagrams (D87): one structure per diagram, labels in English and Brazilian Portuguese.
// Grid positions: col/row (0-based), span = columns wide, rows = rows tall. Drawn by components/BlockDiagram.tsx.
export type Lang = "en" | "pt-BR";
export type Kind = "core" | "store" | "bus" | "agent" | "ext" | "user";
export type Node = { id: string; label: string; sub?: string; col: number; row: number; span?: number; rows?: number; kind?: Kind };
export type Edge = { from: string; to: string; label?: string; dashed?: boolean; both?: boolean };
export type Diagram = { title: string; caption: string; nodes: Node[]; edges: Edge[]; groups?: { label: string; ids: string[] }[] };

const L = (lang: Lang, en: string, pt: string) => (lang === "en" ? en : pt);

export const DIAGRAMS = {
  // ---------------------------------------------------------------- the whole platform
  platform: (l: Lang): Diagram => ({
    title: L(l, "zc8: the core platform", "zc8: a plataforma central"),
    caption: L(l, "One public address (the edge) serves the web app, the API and live NATS; every reading takes one path through NATS.", "Um endereço público (o edge) serve o app web, a API e o NATS ao vivo; toda leitura passa por um só caminho pelo NATS."),
    nodes: [
      { id: "people", label: L(l, "People", "Pessoas"), sub: L(l, "browser, phone, TV", "navegador, celular, TV"), col: 0, row: 0, kind: "user" },
      { id: "agents", label: L(l, "Agents", "Agentes"), sub: L(l, "TV · kiosk · lab PC · site", "TV · quiosque · PC de lab · site"), col: 0, row: 1, kind: "agent" },
      { id: "devices", label: L(l, "Devices", "Dispositivos"), sub: L(l, "sensors, gateways, chargers", "sensores, gateways, carregadores"), col: 0, row: 2, kind: "user" },
      { id: "edge", label: "Edge (Caddy)", sub: "/ · /api · /nats · /docs", col: 1, row: 0 },
      { id: "adapters", label: L(l, "Input adapters", "Adaptadores de entrada"), sub: "HTTP · LoRaWAN · OCPP · upload", col: 1, row: 2 },
      { id: "web", label: L(l, "Web app + docs", "App web + docs"), sub: "React · Astro", col: 2, row: 0 },
      { id: "api", label: "API", sub: L(l, "Bun · Elysia · stateless replicas", "Bun · Elysia · réplicas sem estado"), col: 2, row: 1 },
      { id: "nats", label: "NATS JetStream", sub: "INGEST · DATA · COMMANDS · KV", col: 2, row: 2, kind: "bus" },
      { id: "parser", label: "Parser", sub: L(l, "decodes once (go-parse)", "decodifica uma vez (go-parse)"), col: 2, row: 3 },
      { id: "pg", label: "PostgreSQL", sub: L(l, "orgs, devices, apps · RLS", "orgs, dispositivos, apps · RLS"), col: 3, row: 0, kind: "store" },
      { id: "auth", label: "nats-auth", sub: L(l, "who may publish what", "quem pode publicar o quê"), col: 3, row: 2 },
      { id: "outputs", label: L(l, "Outputs", "Saídas"), sub: L(l, "InfluxDB · webhooks · MQTT", "InfluxDB · webhooks · MQTT"), col: 3, row: 3 },
      { id: "influx", label: "InfluxDB 3 Core", sub: L(l, "recent raw readings (90 days)", "leituras brutas recentes (90 dias)"), col: 4, row: 1, kind: "store" },
      { id: "lake", label: L(l, "Data lake", "Data lake"), sub: L(l, "Iceberg · every reading, for years", "Iceberg · todas as leituras, por anos"), col: 4, row: 3, kind: "store" },
    ],
    edges: [
      { from: "people", to: "edge", label: "HTTPS" },
      { from: "edge", to: "web" },
      { from: "edge", to: "api" },
      { from: "agents", to: "api", label: "HTTPS / NATS" },
      { from: "api", to: "pg", both: true },
      { from: "api", to: "influx", label: L(l, "reads", "leituras"), dashed: true },
      { from: "outputs", to: "lake", label: "Iceberg" },
      { from: "api", to: "nats", both: true },
      { from: "devices", to: "adapters" },
      { from: "adapters", to: "nats", label: "ingest.*" },
      { from: "nats", to: "auth", both: true },
      { from: "nats", to: "parser", label: "INGEST → DATA", both: true },
      { from: "nats", to: "outputs", label: "DATA" },
      { from: "outputs", to: "influx" },
    ],
  }),

  // ---------------------------------------------------------------- the data path
  data: (l: Lang): Diagram => ({
    title: L(l, "The data path", "O caminho dos dados"),
    caption: L(l, "Raw frames land in INGEST; the parser decodes each once and fans it out. Outputs keep their own durable consumers, so a slow one never holds the others back.", "Os quadros brutos chegam ao INGEST; o parser decodifica cada um uma vez e distribui. Cada saída tem seu consumidor durável, então uma lenta nunca segura as outras."),
    nodes: [
      { id: "esp", label: L(l, "NATS / HTTP devices", "Dispositivos NATS / HTTP"), sub: "ESP32, zd1_ token", col: 0, row: 0, kind: "user" },
      { id: "lora", label: L(l, "LoRaWAN sensors", "Sensores LoRaWAN"), sub: "ChirpStack · ThingPark", col: 0, row: 1, kind: "user" },
      { id: "ev", label: L(l, "EV chargers", "Carregadores VE"), sub: "OCPP 1.6J / 2.0.1", col: 0, row: 2, kind: "user" },
      { id: "sd", label: L(l, "SD-card backfill", "Backfill de cartão SD"), sub: L(l, "uploaded later", "enviado depois"), col: 0, row: 3, kind: "user" },
      { id: "http", label: L(l, "HTTP adapter", "Adaptador HTTP"), sub: L(l, "or NATS direct", "ou NATS direto"), col: 1, row: 0 },
      { id: "lns", label: "lns", sub: L(l, "network-server MQTT events", "eventos MQTT do network server"), col: 1, row: 1 },
      { id: "ocpp", label: "ocpp", sub: "CSMS", col: 1, row: 2 },
      { id: "upload", label: "upload", sub: "S3 (Garage)", col: 1, row: 3 },
      { id: "ingest", label: "JetStream INGEST", sub: "ingest.{org}.{device} · 48 h · R3", col: 2, row: 0, rows: 4, kind: "bus" },
      { id: "parser", label: "Parser", sub: L(l, "decode once · dedupe by event id", "decodifica uma vez · dedup por event id"), col: 3, row: 1, rows: 2 },
      { id: "dataS", label: "JetStream DATA", sub: "data.{org}.{team}.{vis}.{device}", col: 4, row: 0, kind: "bus" },
      { id: "rt", label: L(l, "Live (core NATS)", "Ao vivo (NATS core)"), sub: L(l, "rt.* · pub.* → charts", "rt.* · pub.* → gráficos"), col: 4, row: 1, kind: "bus" },
      { id: "kv", label: "KV LAST · GAPS", sub: L(l, "latest value · missing seqs", "último valor · seqs faltando"), col: 4, row: 2, kind: "store" },
      { id: "evt", label: "evt.*", sub: "online / offline", col: 4, row: 3, kind: "bus" },
      { id: "influx", label: "InfluxDB", sub: L(l, "data-influxdb3, per service", "data-influxdb3, por serviço"), col: 5, row: 0, kind: "store" },
      { id: "push", label: L(l, "Webhooks · MQTT out", "Webhooks · MQTT de saída"), sub: "push", col: 5, row: 1, kind: "ext" },
      { id: "alerts", label: L(l, "Alerts · rollups", "Alertas · rollups"), sub: "API jobs", col: 5, row: 2 },
    ],
    edges: [
      { from: "esp", to: "http" },
      { from: "lora", to: "lns" },
      { from: "ev", to: "ocpp" },
      { from: "sd", to: "upload" },
      { from: "http", to: "ingest" },
      { from: "lns", to: "ingest" },
      { from: "ocpp", to: "ingest" },
      { from: "upload", to: "ingest", label: "Zc8-Backfill" },
      { from: "ingest", to: "parser", label: L(l, "consumer parser", "consumidor parser") },
      { from: "parser", to: "dataS" },
      { from: "parser", to: "rt" },
      { from: "parser", to: "kv" },
      { from: "parser", to: "evt" },
      { from: "dataS", to: "influx" },
      { from: "dataS", to: "push", dashed: true },
      { from: "kv", to: "alerts" },
    ],
  }),

  // ---------------------------------------------------------------- tenants, apps, access
  access: (l: Lang): Diagram => ({
    title: L(l, "Tenants, apps and access", "Inquilinos, apps e acesso"),
    caption: L(l, "Every data route resolves the caller's view once (appView), and Postgres row-level security hides other organizations' rows anyway. NATS logins get only their own subjects.", "Toda rota de dados resolve a visão de quem chama uma vez (appView), e a segurança por linha do Postgres esconde as linhas de outras organizações de qualquer forma. Logins no NATS recebem só os próprios subjects."),
    nodes: [
      { id: "person", label: L(l, "Person", "Pessoa"), col: 0, row: 0, kind: "user" },
      { id: "device", label: L(l, "Device or agent", "Dispositivo ou agente"), col: 0, row: 2, kind: "user" },
      { id: "signin", label: L(l, "Sign-in", "Login"), sub: L(l, "password · SSO per org", "senha · SSO por org"), col: 1, row: 0 },
      { id: "natsauth", label: "nats-auth", sub: L(l, "token → role + subjects", "token → papel + subjects"), col: 1, row: 2 },
      { id: "org", label: L(l, "Organization", "Organização"), sub: L(l, "tenant · plan", "inquilino · plano"), col: 2, row: 0, kind: "store" },
      { id: "apps", label: L(l, "Installed apps", "Apps instalados"), sub: "org_apps", col: 2, row: 1, kind: "store" },
      { id: "view", label: "appView", sub: L(l, "the one access resolver", "o único resolvedor de acesso"), col: 2, row: 2 },
      { id: "team", label: L(l, "Teams", "Times"), sub: L(l, "members · leads", "membros · líderes"), col: 3, row: 0, kind: "store" },
      { id: "grants", label: L(l, "Team grants", "Concessões ao time"), sub: L(l, "role + scope on an org app", "papel + escopo num app da org"), col: 3, row: 1, kind: "store" },
      { id: "rls", label: "Postgres RLS", sub: "zc8_tenant · app.org", col: 3, row: 2, kind: "store" },
      { id: "subjects", label: L(l, "NATS permissions", "Permissões NATS"), sub: L(l, "own subjects only", "só os próprios subjects"), col: 1, row: 3, kind: "bus" },
    ],
    edges: [
      { from: "person", to: "signin" },
      { from: "signin", to: "org", label: L(l, "member", "membro") },
      { from: "org", to: "team" },
      { from: "org", to: "apps" },
      { from: "apps", to: "grants" },
      { from: "team", to: "grants" },
      { from: "apps", to: "view" },
      { from: "grants", to: "view" },
      { from: "view", to: "rls" },
      { from: "device", to: "natsauth", label: "zd1_ · ztv1_ · zst1_" },
      { from: "natsauth", to: "subjects" },
    ],
  }),

  // ---------------------------------------------------------------- devices, items, places, points, equipment (D86, D93, D94)
  devices: (l: Lang): Diagram => ({
    title: L(l, "Devices, equipment, measurement points, places and items", "Dispositivos, equipamentos, pontos de medição, locais e itens"),
    caption: L(l, "A device (sends data) is installed at a measurement point, on equipment, or directly in a place. A point is what is measured and where -- its history survives swapping the meter. Equipment (doesn't send data) stands at a point or in a place, or moves with GPS. Places form one tree made in Smart Buildings; spaces are the places people use. Every device and every piece of equipment is one inventory item. Installations and placements are time ranges.", "Um dispositivo (envia dados) é instalado num ponto de medição, num equipamento ou direto num local. Um ponto é o que é medido e onde -- seu histórico sobrevive à troca do medidor. Um equipamento (não envia dados) fica num ponto ou num local, ou se move com GPS. Os locais formam uma árvore feita no Smart Buildings; espaços são os locais que as pessoas usam. Todo dispositivo e todo equipamento é um item do inventário. Instalações e posicionamentos são intervalos de tempo."),
    nodes: [
      { id: "model", label: L(l, "Device model", "Modelo de dispositivo"), sub: L(l, "decoder · sensor types (SI) · equipment type", "decodificador · tipos de sensor (SI) · tipo de equipamento"), col: 0, row: 0, kind: "store" },
      { id: "device", label: L(l, "Device", "Dispositivo"), sub: L(l, "sends data", "envia dados"), col: 1, row: 0 },
      { id: "item", label: L(l, "Inventory item", "Item do inventário"), sub: L(l, "one per box you own", "um por caixa que você possui"), col: 1, row: 2, kind: "store" },
      { id: "equipment", label: L(l, "Equipment", "Equipamento"), sub: L(l, "hydrometer · panel · tank · vehicle", "hidrômetro · quadro · reservatório · veículo"), col: 2, row: 1 },
      { id: "point", label: L(l, "Measurement point", "Ponto de medição"), sub: L(l, "\"Water inlet – Bloco A\"", "\"Entrada de água – Bloco A\""), col: 2, row: 0 },
      { id: "place", label: L(l, "Place", "Local"), sub: L(l, "site › building › floor › room · area (outline)", "campus › prédio › andar › sala · área (contorno)"), col: 3, row: 0, rows: 2, kind: "store" },
      { id: "gps", label: "GPS", sub: L(l, "mobile equipment", "equipamento móvel"), col: 3, row: 2, kind: "ext" },
    ],
    groups: [
      { label: L(l, "Devices app", "App Dispositivos"), ids: ["model", "device"] },
      { label: L(l, "Inventory", "Inventário"), ids: ["item", "equipment"] },
      { label: "Smart Buildings", ids: ["place"] },
    ],
    edges: [
      { from: "device", to: "model" },
      { from: "device", to: "point", label: L(l, "installed at", "instalado em") },
      { from: "device", to: "equipment", label: L(l, "or on", "ou em"), dashed: true },
      { from: "point", to: "place", label: L(l, "in", "em") },
      { from: "equipment", to: "point", label: L(l, "at / in", "em"), dashed: true },
      { from: "equipment", to: "gps", label: L(l, "or moves", "ou se move"), dashed: true },
      { from: "item", to: "device", label: L(l, "is", "é"), dashed: true },
      { from: "item", to: "equipment", label: L(l, "is", "é"), dashed: true },
    ],
  }),

  lifecycle: (l: Lang): Diagram => ({
    title: L(l, "An item's life", "A vida de um item"),
    caption: L(l, "Numbered when received; registered, installed, moved and removed later, each step recorded.", "Numerado ao ser recebido; cadastrado, instalado, movido e retirado depois, cada passo registrado."),
    nodes: [
      { id: "recv", label: L(l, "Received", "Recebido"), sub: L(l, "numbered or 'to be labeled'", "numerado ou 'a etiquetar'"), col: 0, row: 0, kind: "store" },
      { id: "reg", label: L(l, "Registered as a device", "Cadastrado como dispositivo"), sub: L(l, "keys · credentials · in stock", "chaves · credenciais · em estoque"), col: 1, row: 0 },
      { id: "inst", label: L(l, "Installed", "Instalado"), sub: L(l, "at a point, on equipment or in a place", "num ponto, equipamento ou local"), col: 2, row: 0 },
      { id: "move", label: L(l, "Moved / removed", "Movido / retirado"), sub: L(l, "back to stock", "volta ao estoque"), col: 3, row: 0 },
      { id: "end", label: L(l, "Retired or lost", "Baixado ou perdido"), col: 4, row: 0, kind: "store" },
    ],
    edges: [
      { from: "recv", to: "reg" },
      { from: "reg", to: "inst" },
      { from: "inst", to: "move", both: true },
      { from: "move", to: "end" },
    ],
  }),

  // ---------------------------------------------------------------- agents
  agents: (l: Lang): Diagram => ({
    title: L(l, "Agents: zc8's software on the organization's hosts", "Agentes: o software do zc8 nos hosts da organização"),
    caption: L(l, "Agents dial out (no inbound ports), each with its own token; presence changes become fleet events that alerts can watch.", "Os agentes discam para fora (sem portas de entrada), cada um com seu token; mudanças de presença viram eventos da frota que os alertas observam."),
    nodes: [
      { id: "cams", label: L(l, "Cameras · drones", "Câmeras · drones"), sub: "RTSP · ONVIF · RTMP · SRT", col: 0, row: 0, kind: "user" },
      { id: "screens", label: L(l, "TVs and monitors", "TVs e monitores"), col: 0, row: 1, kind: "user" },
      { id: "pcs", label: L(l, "Lab PCs", "PCs de laboratório"), col: 0, row: 2, kind: "user" },
      { id: "local", label: L(l, "A local zc8 (site)", "Um zc8 local (site)"), col: 0, row: 3, kind: "user" },
      { id: "tv", label: "zctv-agent", sub: L(l, "beside MediaMTX", "ao lado do MediaMTX"), col: 1, row: 0, kind: "agent" },
      { id: "kiosk", label: "kiozc-agent", sub: L(l, "kiosk player", "player de quiosque"), col: 1, row: 1, kind: "agent" },
      { id: "pc", label: "pc-agent", sub: L(l, "in use · software", "em uso · software"), col: 1, row: 2, kind: "agent" },
      { id: "zc", label: "zc-agent", sub: L(l, "relay · updates · config", "relay · atualizações · config"), col: 1, row: 3, kind: "agent" },
      { id: "api", label: "API", sub: L(l, "Administration › Agents", "Administração › Agentes"), col: 2, row: 0, rows: 2 },
      { id: "nats", label: "NATS", sub: L(l, "heartbeat · commands · config", "heartbeat · comandos · config"), col: 2, row: 2, rows: 2, kind: "bus" },
      { id: "presence", label: L(l, "Fleet presence", "Presença da frota"), sub: L(l, "online/offline → alerts", "online/offline → alertas"), col: 3, row: 1, kind: "store" },
    ],
    edges: [
      { from: "cams", to: "tv" },
      { from: "kiosk", to: "screens" },
      { from: "pcs", to: "pc", dashed: true },
      { from: "local", to: "zc", dashed: true },
      { from: "tv", to: "api", label: "ztv1_" },
      { from: "kiosk", to: "api", label: "zk1_" },
      { from: "pc", to: "api", label: "zpc1_ HTTPS" },
      { from: "zc", to: "nats", label: "zst1_" },
      { from: "api", to: "presence" },
    ],
  }),

  // ---------------------------------------------------------------- sites (D84)
  sites: (l: Lang): Diagram => ({
    title: L(l, "Managed sites and signed updates", "Sites gerenciados e atualizações assinadas"),
    caption: L(l, "A site keeps working offline; its agent relays the backlog when it reconnects (acked only after the SaaS stores it) and applies only releases signed with keys it trusts.", "Um site continua funcionando offline; seu agente envia o acumulado quando reconecta (confirmado só depois que o SaaS grava) e aplica só releases assinadas com chaves em que confia."),
    nodes: [
      { id: "siteapp", label: L(l, "Site zc8", "zc8 do site"), sub: L(l, "same apps, same ids", "mesmos apps, mesmos ids"), col: 0, row: 0 },
      { id: "sitenats", label: L(l, "Site NATS DATA", "DATA do NATS do site"), sub: L(l, "kept while offline", "guardado offline"), col: 0, row: 1, kind: "bus" },
      { id: "compose", label: "docker compose", sub: L(l, "the site's services", "os serviços do site"), col: 0, row: 2, kind: "store" },
      { id: "zc", label: "zc-agent", sub: L(l, "verifies · backs up · rolls back", "verifica · faz backup · desfaz"), col: 1, row: 1, kind: "agent" },
      { id: "saasnats", label: L(l, "SaaS NATS DATA", "DATA do NATS do SaaS"), col: 2, row: 0, kind: "bus" },
      { id: "saasapi", label: L(l, "SaaS API · Sites", "API do SaaS · Sites"), sub: L(l, "window · approval · canaries", "janela · aprovação · canários"), col: 2, row: 1 },
      { id: "release", label: "zc-release", sub: L(l, "Ed25519, offline key", "Ed25519, chave offline"), col: 2, row: 2, kind: "ext" },
    ],
    groups: [
      { label: L(l, "Site (offline-first)", "Site (offline primeiro)"), ids: ["siteapp", "sitenats", "compose", "zc"] },
      { label: "SaaS", ids: ["saasnats", "saasapi", "release"] },
    ],
    edges: [
      { from: "siteapp", to: "sitenats" },
      { from: "sitenats", to: "zc", label: L(l, "consumer", "consumidor") },
      { from: "zc", to: "saasnats", label: L(l, "relay", "relay") },
      { from: "saasapi", to: "zc", label: L(l, "config · commands · updates", "config · comandos · atualizações"), both: true },
      { from: "zc", to: "siteapp", label: "/api/site/apply", dashed: true },
      { from: "zc", to: "compose", label: L(l, "signed update", "atualização assinada") },
      { from: "release", to: "saasapi", label: L(l, "manifest + signature", "manifesto + assinatura") },
    ],
  }),

  // ---------------------------------------------------------------- integrations
  lorawan: (l: Lang): Diagram => ({
    title: L(l, "Network servers (LoRaWAN)", "Network servers (LoRaWAN)"),
    caption: L(l, "zc8 provisions devices on the network server and reads its events; downlinks are checked against the uplinks that follow them.", "O zc8 cadastra dispositivos no network server e lê seus eventos; os downlinks são conferidos pelos uplinks que vêm depois."),
    nodes: [
      { id: "sensor", label: L(l, "LoRaWAN sensors", "Sensores LoRaWAN"), col: 0, row: 0, kind: "user" },
      { id: "gw", label: "Gateways", col: 1, row: 0, kind: "user" },
      { id: "ns", label: "Network server", sub: "ChirpStack · ThingPark", col: 2, row: 0, kind: "ext" },
      { id: "lns", label: "lns", sub: L(l, "MQTT, every configured server", "MQTT, cada server configurado"), col: 3, row: 0 },
      { id: "ingest", label: "INGEST", col: 4, row: 0, kind: "bus" },
      { id: "api", label: "API", sub: L(l, "Integrations › Network servers", "Integrações › Network servers"), col: 2, row: 1 },
      { id: "pg", label: "lns.*", sub: L(l, "mirror · uplinks · downlinks", "espelho · uplinks · downlinks"), col: 3, row: 1, kind: "store" },
    ],
    edges: [
      { from: "sensor", to: "gw", both: true },
      { from: "gw", to: "ns", both: true },
      { from: "ns", to: "lns", label: L(l, "events", "eventos") },
      { from: "lns", to: "ingest", label: L(l, "registered devices", "dispositivos cadastrados") },
      { from: "api", to: "ns", label: L(l, "devices · downlinks", "dispositivos · downlinks") },
      { from: "lns", to: "pg" },
      { from: "api", to: "pg", both: true },
    ],
  }),

  storage: (l: Lang): Diagram => ({
    title: L(l, "Data storage (InfluxDB)", "Armazenamento de dados (InfluxDB)"),
    caption: L(l, "Each InfluxDB service has its own NATS identity and consumer; storage routes state where an organization's, team's or data class's readings live.", "Cada serviço InfluxDB tem identidade e consumidor próprios no NATS; as rotas de armazenamento dizem onde ficam as leituras de uma organização, time ou classe de dados."),
    nodes: [
      { id: "data", label: "DATA", col: 0, row: 0, kind: "bus" },
      { id: "routes", label: L(l, "Storage routes", "Rotas de armazenamento"), sub: L(l, "home per org / team / class", "casa por org / time / classe"), col: 0, row: 1, kind: "store" },
      { id: "out", label: "data-influxdb3", sub: L(l, "one adapter per service", "um adaptador por serviço"), col: 1, row: 0 },
      { id: "api", label: "API", sub: L(l, "servers › databases › services", "servidores › bancos › serviços"), col: 1, row: 1 },
      { id: "influx", label: L(l, "InfluxDB 3 servers", "Servidores InfluxDB 3"), sub: L(l, "main + audit per data class", "principal + auditoria por classe"), col: 2, row: 0, rows: 2, kind: "store" },
    ],
    edges: [
      { from: "data", to: "out", label: L(l, "own consumer", "consumidor próprio") },
      { from: "out", to: "influx" },
      { from: "api", to: "influx", label: L(l, "reads", "leituras"), dashed: true },
      { from: "routes", to: "api", both: true },
      { from: "api", to: "out", label: L(l, "config", "config"), dashed: true },
    ],
  }),

  // ---------------------------------------------------------------- D89 the data lake
  lake: (l: Lang): Diagram => ({
    title: L(l, "The data lake (Iceberg)", "O data lake (Iceberg)"),
    caption: L(l, "One writer follows DATA and commits Parquet files through the Lakekeeper catalog; the API reads days older than InfluxDB's window from it, and SQL and exports read it per organization.", "Um gravador segue o DATA e grava arquivos Parquet pelo catálogo Lakekeeper; a API lê dele os dias mais antigos que a janela do InfluxDB, e o SQL e as exportações o leem por organização."),
    nodes: [
      { id: "data", label: "DATA", sub: "NATS JetStream", col: 0, row: 0, kind: "bus" },
      { id: "pg", label: "PostgreSQL", sub: L(l, "devices, assets, units", "dispositivos, ativos, unidades"), col: 0, row: 1, kind: "store" },
      { id: "writer", label: L(l, "Lake writer", "Gravador do lake"), sub: L(l, "one · commits every 10 min", "um · grava a cada 10 min"), col: 1, row: 0 },
      { id: "maint", label: L(l, "Maintenance", "Manutenção"), sub: L(l, "retention · compaction", "retenção · compactação"), col: 1, row: 1 },
      { id: "catalog", label: "Lakekeeper", sub: L(l, "Iceberg REST catalog", "catálogo REST Iceberg"), col: 2, row: 0, kind: "store" },
      { id: "files", label: L(l, "S3 bucket", "Bucket S3"), sub: L(l, "Parquet by org / class / day", "Parquet por org / classe / dia"), col: 2, row: 1, kind: "store" },
      { id: "api", label: "API (DuckDB)", sub: L(l, "history · SQL · downloads", "histórico · SQL · downloads"), col: 3, row: 0 },
      { id: "exports", label: L(l, "Your bucket", "Seu bucket"), sub: L(l, "daily Parquet export", "exportação diária em Parquet"), col: 3, row: 1, kind: "ext" },
    ],
    edges: [
      { from: "data", to: "writer" },
      { from: "pg", to: "writer", label: L(l, "context", "contexto"), dashed: true },
      { from: "writer", to: "catalog", label: L(l, "commit", "commit") },
      { from: "writer", to: "files" },
      { from: "maint", to: "files" },
      { from: "api", to: "catalog", dashed: true },
      { from: "files", to: "api", label: L(l, "read-only key", "chave só de leitura") },
      { from: "files", to: "exports" },
    ],
  }),

  // ---------------------------------------------------------------- D90 building on zc8
  developers: (l: Lang): Diagram => ({
    title: L(l, "Building on zc8", "Construindo sobre o zc8"),
    caption: L(l, "Browser apps trade a publishable key for 15-minute tokens; servers and notebooks use secret keys; AI reads cameras over RTSP or SRT; BI tools read the daily exports.", "Apps no navegador trocam uma chave publicável por tokens de 15 minutos; servidores e notebooks usam chaves secretas; a IA lê câmeras por RTSP ou SRT; ferramentas de BI leem as exportações diárias."),
    nodes: [
      { id: "web", label: L(l, "Your web app", "Seu app web"), sub: "Vite · @zc8/sdk", col: 0, row: 0, kind: "user" },
      { id: "srv", label: L(l, "Server · notebook", "Servidor · notebook"), sub: "Python · Node · BI", col: 0, row: 1, kind: "user" },
      { id: "ai", label: L(l, "AI detection", "Detecção por IA"), sub: "OpenCV · YOLO", col: 0, row: 2, kind: "user" },
      { id: "api", label: "/api/v1", sub: L(l, "token · devices · series · live · SQL", "token · dispositivos · séries · ao vivo · SQL"), col: 1, row: 0, rows: 2 },
      { id: "tv", label: L(l, "TV agent", "Agente de TV"), sub: "MediaMTX", col: 1, row: 2, kind: "agent" },
      { id: "lake", label: L(l, "Data lake", "Data lake"), col: 2, row: 1, kind: "store" },
      { id: "nats", label: "NATS", sub: L(l, "live readings", "leituras ao vivo"), col: 2, row: 0, kind: "bus" },
    ],
    edges: [
      { from: "web", to: "api", label: L(l, "publishable key → token", "chave publicável → token") },
      { from: "srv", to: "api", label: L(l, "secret key", "chave secreta") },
      { from: "api", to: "nats", dashed: true },
      { from: "api", to: "lake", dashed: true },
      { from: "api", to: "tv", label: L(l, "10-min play link", "link de 10 min"), dashed: true },
      { from: "ai", to: "tv", label: "RTSP · SRT" },
    ],
  }),

  forwarding: (l: Lang): Diagram => ({
    title: L(l, "Forwarding (webhooks, MQTT out)", "Encaminhamento (webhooks, MQTT de saída)"),
    caption: L(l, "Each forwarding service owns its \"what to send\"; failed deliveries are retried with backoff, never dropped.", "Cada serviço de encaminhamento tem seu \"o que enviar\"; entregas que falham são repetidas com espera crescente, nunca descartadas."),
    nodes: [
      { id: "data", label: "DATA", col: 0, row: 0, kind: "bus" },
      { id: "push", label: "push", sub: L(l, "batches · HMAC signature", "lotes · assinatura HMAC"), col: 1, row: 0 },
      { id: "hook", label: "Webhooks", sub: "HTTPS JSON", col: 2, row: 0, kind: "ext" },
      { id: "mqtt", label: L(l, "MQTT brokers", "Brokers MQTT"), col: 2, row: 1, kind: "ext" },
      { id: "api", label: "API", sub: L(l, "Integrations › Forwarding", "Integrações › Encaminhamento"), col: 1, row: 1 },
    ],
    edges: [
      { from: "data", to: "push" },
      { from: "push", to: "hook" },
      { from: "push", to: "mqtt" },
      { from: "api", to: "push", label: L(l, "what to send", "o que enviar"), dashed: true },
    ],
  }),

  other: (l: Lang): Diagram => ({
    title: L(l, "Other integrations", "Outras integrações"),
    caption: L(l, "Sign-in with each organization's identity provider, OpenProject work packages, DJI Pilot 2 and EV chargers.", "Login com o provedor de identidade de cada organização, work packages do OpenProject, DJI Pilot 2 e carregadores VE."),
    nodes: [
      { id: "idp", label: L(l, "Identity providers", "Provedores de identidade"), sub: "OIDC · SAML", col: 0, row: 0, kind: "ext" },
      { id: "pilot", label: "DJI Pilot 2", sub: L(l, "telemetry, routes; video by RTMP to a TV agent", "telemetria, rotas; vídeo por RTMP a um agente de TV"), col: 0, row: 1, kind: "user" },
      { id: "charger", label: L(l, "EV chargers", "Carregadores VE"), col: 0, row: 2, kind: "user" },
      { id: "api", label: "API", sub: L(l, "SSO · OpenProject sync · xEV", "SSO · sync OpenProject · xEV"), col: 1, row: 0 },
      { id: "natsmqtt", label: L(l, "NATS MQTT listener", "Listener MQTT do NATS"), sub: "zdj1_", col: 1, row: 1, kind: "bus" },
      { id: "ocpp", label: "ocpp", sub: L(l, "CSMS · smart charging", "CSMS · recarga inteligente"), col: 1, row: 2 },
      { id: "op", label: "OpenProject", sub: L(l, "work packages ↔ zc8 links", "work packages ↔ links do zc8"), col: 2, row: 0, kind: "ext" },
      { id: "lns", label: L(l, "lns DJI bridge", "Ponte DJI do lns"), sub: "Cloud API", col: 2, row: 1 },
    ],
    edges: [
      { from: "idp", to: "api", label: "SSO" },
      { from: "api", to: "op", both: true },
      { from: "pilot", to: "natsmqtt", label: "MQTT" },
      { from: "natsmqtt", to: "lns" },
      { from: "charger", to: "ocpp", label: "WebSocket" },
    ],
  }),
} satisfies Record<string, (l: Lang) => Diagram>;

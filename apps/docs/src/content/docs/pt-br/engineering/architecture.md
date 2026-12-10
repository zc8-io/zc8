---
title: "Arquitetura"
description: "A arquitetura da plataforma: multi-inquilino, esquemas, serviços e como se encaixam."
---

Situação: proposta (2026-11-13). Descreve para onde o modelo de organização/time/app em `apps/api` + `apps/web`
deve ir para que a mesma plataforma sirva uma universidade (zc8.example.com hoje) e, depois, cidades, estados,
empresas, fazendas e qualquer vertical — sem um branch de código por tipo de cliente.

## 1. A ideia central

"Campus inteligente" não é um produto, é uma instância de um padrão geral:

> **Um inquilino opera um ou mais locais físicos. As pessoas desse inquilino trabalham em times. Os times
> usam apps. Os apps leem dados de coisas instaladas nos locais.**

Uma universidade, uma prefeitura, uma cooperativa agrícola e uma fábrica cabem nessa frase. Só o
*vocabulário* e o *pacote de apps* mudam, nunca o modelo. Então nada no código deve se ramificar em
"isto é uma universidade?" — verticais são **templates + pacotes de apps**, não forks.

## 2. Os seis primitivos

| # | Primitivo | O que é | Existe hoje? |
|---|---|---|---|
| 1 | **Organização** (inquilino) | Fronteira de cobrança + isolamento. Universidade, cidade, empresa, fazenda. | ✅ `auth.organization` |
| 2 | **Membro** | A participação de um usuário em uma organização, com um papel na organização (owner/admin/member/…). | ✅ `auth.member` |
| 3 | **Time** | Um grupo de *membros da organização* com um propósito: racing, manutenção, CIPA, laboratório agro. | ✅ `auth.team` + `projects.projects` |
| 4 | **Local / árvore de ativos** | O mundo físico: campus → prédio → andar → sala → equipamento. Cidade → bairro → rua → poste. Fazenda → talhão → silo. | ✅ árvore `public.assets`, `organization_id` + `asset_type`; um ativo raiz é um local |
| 5 | **App** | Uma funcionalidade (telemetria, mapas, manutenção, segurança, displays, relatórios). Catálogo definido no código. | ✅ `APP_CATALOG` + `projects.org_apps` / `projects.team_apps` |
| 6 | **Coisa** | Dispositivo → sensores, ligado a um ativo. Os dados passam por NATS → InfluxDB3. | ✅ registro + pipeline NATS (escala bem) |

Mais dois transversais que já existem: **concessões de recurso** (`access.resource_grants`,
"qual ativo/sensor" com granularidade fina) e **superfícies públicas** (páginas públicas, painéis de TV).

```
Organização (imt)
 ├─ Membros (auth.member, papel na organização)
 │    └─ Times = subconjuntos de membros  ── racing · manutenção · cipa
 │          └─ apps habilitados (team_apps)
 ├─ Apps instalados (org_apps -- o que a organização tem / paga)
 ├─ Locais (raízes da árvore de ativos)  ── Campus São Caetano · Campus São Paulo
 │     └─ prédios → salas → equipamentos ← dispositivos → sensores
 └─ Superfícies públicas: páginas públicas · dashboards públicos · displays (videowall/TVs)
```

## 3. A lacuna: "onde os dados ficam" ≠ "quem abre o app"

Hoje a regra é "cada app vive em exatamente um nível, decidido pelos dados que ele lê": apps da organização
(`/{org}/maps`) vs apps de time (`/{org}/{team}/telemetry`). Essa regra está certa **para URLs e escopo de
dados** — mantenha. O que falta é o segundo eixo: **quem pode usar**.

O time de manutenção é o exemplo que quebra o modelo atual:

- Ele precisa de **dados da organização inteira**: toda a árvore de ativos do campus, os sensores de todos os prédios (mapas).
- Mas também é dono de **trabalho específico do time**: ordens de serviço, planos de manutenção, a fila dos técnicos.
- E os membros do racing *não* devem ver a fila de ordens de serviço da manutenção, enquanto o time da
  CIPA deve ver os apps de segurança e ninguém mais precisa deles.

Então separe em dois eixos independentes:

| Eixo | Pergunta | Valores | Decide |
|---|---|---|---|
| **Escopo de dados** (por app, no código) | De quem são os dados que este app lê? | `org` · `team` | O nível da URL (`/{org}/app` vs `/{org}/{team}/app`) e o filtro da consulta |
| **Acesso** (por inquilino, no banco) | Quem pode abri-lo? | papel na organização, participação em time, concessão ao usuário | Visibilidade no menu lateral + proteção da rota |

E duas tabelas no banco para expressar o acesso:

```
org_apps      (organization_id, app_slug, plan, installed_at)       -- a organização TEM este app (direito / cobrança)
team_apps (team_id, app_slug)                                      -- este time o USA
```

Regra de resolução para "o usuário U pode abrir o app A na organização O":

1. A precisa estar em `org_apps` para O (não instalado → 404, nunca só escondido).
2. U é `owner`/`admin` da organização → sim.
3. Senão U precisa estar em pelo menos um time de O cujo `team_apps` inclua A.
4. Dentro do app, a visibilidade por linha vem de `resource_grants` (subárvore de ativos / sensor).

Consequências:
- **Apps da organização passam a poder ser concedidos a times**: habilite `maps` + `maintenance` para o time
  de manutenção, `safety` para o time da CIPA, sem mudar as URLs.
- **A comissão da CIPA vira um time.** `committees.workplace_committees` já tem `team_id`; a lista de membros
  da comissão deve *ser* a lista de membros do time (`auth.team_member`) em vez de uma paralela.
  `committee_members` guarda só o que um time não modela (papel presidente/secretário, datas do mandato,
  eleito/indicado).
- Um usuário que está em dois times vê a **união** dos apps deles. O menu lateral vira "meus apps", não
  "todo app que existe".

### Papéis no time

O `team_member` do Better Auth não tem papel. Acrescente `projects.team_roles (team_id, user_id, role)` com
`lead | member | viewer` (ou use o plugin de controle de acesso do Better Auth com papéis próprios). Um
*líder* da manutenção atribui ordens de serviço; um *técnico* as executa.

## 4. Apps como um catálogo com manifesto

Substitua os `ORG_APPS` / `TEAM_APPS` / links literais espalhados em `$org/index.tsx` por um manifesto por
app, compartilhado por api + web (`packages/apps-catalog`):

```ts
defineApp({
  slug: "maintenance",
  dataScope: "org",            // URL /{org}/maintenance, lê os ativos da organização inteira
  verticals: ["campus", "city", "industry", "agro"],
  permissions: ["view", "operate", "admin"],
  requires: ["assets"],        // depende da árvore de ativos estar preenchida
  label: { pt: "Manutenção", en: "Maintenance" },
  icon: "Wrench",
});
```

Três níveis de apps (o terceiro já tem uma rota provisória, `$org/$project/apps/$slug`):

| Nível | Feito por | Exemplo | Deploy |
|---|---|---|---|
| **Apps centrais** | desenvolvedores do zc8 | maps, registry, maintenance, safety, displays | código |
| **Apps verticais** | desenvolvedores do zc8, habilitados por vertical | telemetria de corrida, irrigação, iluminação pública | código, desligado por padrão |
| **Apps / dashboards próprios** | usuários do inquilino | "painel de energia do Bloco H" | uma especificação JSON guardada, renderizada por um motor genérico de blocos — sem deploy |

## 5. Manutenção — o primeiro app que cruza sensores e pessoas

A manutenção é onde o lado "sensores escalam muito bem" encontra o lado "times escalam também":

```
leitura de sensor ─▶ regra (limite / sem dados / anomalia) ─▶ alerta ─▶ ordem de serviço ─▶ técnico atribuído
   (NATS DATA)          (regras de alerta, da organização)     (evt)    (app de manutenção)   (membro do time)
```

Tabelas mínimas (esquema `maintenance`, todas com `organization_id`):
`work_orders (asset_id, team_id, status, priority, assignee_id, source_alert_id, …)`,
`maintenance_plans (asset_id, recurrence, checklist jsonb)`, `alert_rules (scope asset/sensor,
condition, target_team_id)`. O mesmo modelo de ordem de serviço serve para um ar-condicionado do campus, um
poste da cidade ou a bomba de irrigação de uma fazenda — só a árvore de ativos muda.

## 6. Displays (videowall / TVs remotas)

As páginas `/public/tv/*` existentes são rotas fixas no código. Generalize no app **displays**
(da organização, habilitado para o time que cuidar das telas da recepção):

```
dashboards  (id, organization_id, team_id?, spec jsonb, visibility: private|org|public)
playlists   (id, organization_id, items: [{dashboard_id, seconds}])
displays    (id, organization_id, site_asset_id, name, playlist_id, pairing_code, token_sha256, last_seen_at)
```

- **Pareamento**: a TV abre `zc8.io/d` → mostra um código de 6 dígitos → um admin o digita no app displays
  → a TV recebe um **token de display** de longa duração (uma identidade de dispositivo, não uma sessão de
  usuário — a mesma ideia dos tokens `zd1_` de dispositivo do NATS). Nunca um login por teclado em uma TV.
- **Dados**: a TV assina `pub.{dashboard}.{widget}` (já reservado no projeto do NATS, hoje sem efeito no
  `services/parser`) com concessões somente leitura limitadas à playlist dela.
- **Operação**: heartbeat de `last_seen_at` via `evt.…online|offline` → o app displays mostra quais TVs estão
  apagadas; as playlists mudam remotamente sem tocar na TV.
- `/public/tv/work` e `/public/tv/visitors` viram os dois primeiros dashboards semeados.

## 7. Multi-inquilino em cada camada

| Camada | Hoje | Necessário |
|---|---|---|
| Postgres (tabelas da plataforma) | `organization_id` em projects/content/committees/access ✅ | Acrescentar em `assets`, `devices`, `sensors` (o registro é de um inquilino só!). Depois RLS chaveado em uma configuração `app.current_org`. |
| Banco da CIPA | separado, de um inquilino só | Migrar para `committees` (já projetado para isso). |
| NATS | os subjects já levam `{org}`/`{team}` ✅ | Contas por organização só se um inquilino precisar de isolamento forte. |
| InfluxDB3 | um banco `iot_sensors` | Acrescentar a tag `org` agora (barato); banco por inquilino para os grandes (uma cidade) depois. |
| Rotas web | listas permitidas `KNOWN_ORGS`/`KNOWN_PROJECTS` | Consulta real de participação (um endpoint: `GET /api/me/context` → organizações, times, apps). |

## 8. Domínios: zc8.io e white label

```
zc8.io/                     página da plataforma
zc8.io/{org}/…              página padrão de cada inquilino
zc8.example.com/…               domínio próprio → organização "imt"
```

Acrescente `org_domains (hostname, organization_id, is_primary)`. Em um domínio próprio os caminhos ficam
**idênticos** (`zc8.example.com/imt/maintenance`), a raiz só redireciona para `/{org}` e o tema vem da
organização (logo/cores em `organization.metadata`). Uma árvore de rotas, nenhum build por domínio. Os
`trustedOrigins` do Better Auth leem da mesma tabela.

## 9. Escalando além das universidades

| Vertical | Organização | Locais (raízes de ativos) | Times típicos | Pacote de apps |
|---|---|---|---|---|
| Universidade | IMT | campi | manutenção, CIPA, corrida, laboratórios | maps, maintenance, safety, telemetry, displays |
| Cidade | Prefeitura X | bairros / prédios públicos | obras, defesa civil, trânsito | maps, maintenance, alerts, displays, dashboards públicos |
| Estado / município | Governo Y | cidades (ou suborganizações, veja abaixo) | meio ambiente, infraestrutura | reports, maps, dashboards públicos |
| Empresa / indústria | Fábrica Z | plantas → linhas → máquinas | manutenção, SSMA, produção | maintenance, safety, telemetry |
| Agro | Fazenda W | fazendas → talhões → silos | operação de campo, agronomia | maps, irrigation, weather, maintenance |

Um **template de vertical** = semente de times padrão + `org_apps` + vocabulário de tipos de ativo
(ex. "prédio/andar/sala" vs "talhão/parcela/silo"). Criar um inquilino a partir de um template é uma
transação; tudo depois é configuração.

**Hierarquia de inquilinos** (estado → município → cidade): não aninhe organizações ainda. Acrescente um
`parent_organization_id` opcional depois para *federação* (um estado lendo dashboards públicos agregados das
suas cidades) — os dados continuam pertencendo à organização de cada cidade.

## 10. Roteiro

Substituído, para tudo depois da fase 2, pela ordem de construção em `DECISIONS.md` (registro de decisões,
2026-11-13); as linhas abaixo ficam como histórico.

| Fase | Entrega | Destrava |
|---|---|---|
| ✅ 0 | time `maintenance`; `project_modules` define os apps do time no menu lateral + página do time | listas de apps por time |
| ✅ 1 | `GET /api/me/context` (`apps/api/src/access/apps.ts`) → substituiu `KNOWN_ORGS`/`KNOWN_PROJECTS`; `projects.org_apps`; regra de acesso do §3 por trás de `requireApp(slug)` em toda rota de app; catálogo em `@zc8/types` | multi-organização real, apps concedidos a times |
| ✅ 1b | fusão do esquema do zc8 (§11): UUIDv7 em tudo, `organization_id` no registro, catálogo de dispositivos, grupos de dispositivos, credenciais, comandos, cobrança, dashboards/displays; stubs do NATS gerados a partir do Postgres | um esquema para o repositório oficial |
| ✅ 2 | §3 aplicado em toda rota de dados da API (`src/access/guard.ts`, token de serviço para chamadas internas, `LEGACY_DATA_ORG` para dados anteriores ao multi-inquilino); registro com escopo de organização; FKs compostas da mesma organização; parser/nats-auth/upload leem o Postgres (`packages/go-infra/postgres`); verificado com um segundo inquilino | um 2º inquilino com segurança |
| 2c | ✅ RLS no Postgres como defesa em profundidade (papel `zc8_tenant` + `app.org` por requisição, DECISIONS.md D7 passo 7); multi-inquilino no InfluxDB para o caminho NATS (o `data-influxdb3` escreve toda organização em um banco — rotear por organização ou acrescentar uma tag `org`); tokens de display para fechar as leituras públicas das TVs da CIPA | endurecimento |
| 2b | camada de transporte do zc8: registro de serviços + configurações por serviço + perfis de integração (veja §11 "ainda não fundido") | adaptadores configurados pela interface |
| 3 | App de manutenção (ordens de serviço + regras de alerta) | primeiro fluxo que cruza times e sensores |
| 4 | App displays (pareamento, playlists, distribuição `pub.*`) | videowall / TVs remotas |
| 5 | `org_domains` + zc8.io; templates de vertical; cadastro próprio de inquilinos | onboarding SaaS |
| 6 | Dashboards próprios (motor de especificação do nível 3) | inquilinos montam os seus |

## 11. Mapa de esquemas (fusão do zc8, 2026-11-13)

Fundido do repositório anterior do zc8 (`apps/api/src/db/schema.ts`, o console de administração em
`apps/web/src/components/admin-dashboard.tsx`) na estrutura e nos subjects NATS deste repositório, para que
este repositório possa depois ser fundido de volta como o oficial.

**Regra de identidade:** todo id de organização, time, usuário, dispositivo, sensor, ativo, grupo, dashboard,
display, plano … é um **UUIDv7** (coluna `uuid`, padrão do banco `uuidv7()`, Better Auth via `Bun.randomUUIDv7()`).
Na fronteira do NATS o mesmo id é escrito como 32 hex minúsculos (`subjectToken()` em
`@zc8/types`). O zc8 usava `bigserial` para organizações/times/apps — não foi trazido.

| Esquema Postgres | Tabelas | Equivalente no zc8 |
|---|---|---|
| `auth` (Better Auth) | `user` (+ `role` do plugin admin: `admin` da plataforma), `session`, `account`, `verification`, `organization`, `member` (papel na organização), `team`, `team_member` (+ `role` lead/member), `invitation` | `users`, `organizations`, `organization_members`, `teams`, `team_members`, `user_roles` |
| `projects` | `projects` (companheiro do time), `org_apps`, `team_apps`, `org_domains` | — (novo) |
| `billing` | `plans` (limites), `subscription` (formato do plugin Stripe do Better Auth, `reference_id` = organização) | `user_plans_config`, `users.plan` |
| `public` (registro) | `assets` (locais), `devices`, `sensors`, `device_buses`, `modbus_channels`, `device_vendors`, `device_models`, `device_model_sensors`, `device_credentials`, `device_groups`, `device_group_devices`, `device_group_sensor_types`, `commands`, view `nats_device_profiles` | `devices`, `device_vendors`, `device_models`, `device_sensors`, `applications`, `application_devices`, `application_sensor_types`, `command_log` |
| `dashboards` | `dashboards`, `playlists`, `playlist_items`, `displays` | — (novo) |
| `content`, `access`, `committees` | mesmo formato, FKs uuid | — |

**Nomes:** "apps" = funcionalidades de interface (maps, telemetry, safety, displays…). As "applications" do zc8
(agrupamentos de dispositivos de um time) são **grupos de dispositivos** aqui.

**Planos:** a organização é o cliente. `billing.subscription` → limites de `billing.plans`, aplicados pelos
próprios hooks de organização do Better Auth (`maximumTeams`, `membershipLimit`) via
`src/billing/limits.ts`; quem pode *criar* uma organização é política da plataforma
(`allowUserToCreateOrganization`: admins da plataforma até existir o cadastro próprio). Ligar o
`@better-auth/stripe` depois reaproveita `subscription` como está.

**Deliberadamente não fundido (ainda):**
- o registro de serviços do zc8 (`services`, `service_providers`, 11 tabelas `service_*_config`) e
  `integration_profiles` — a camada de configuração de transporte/adaptadores (roteiro 2b).
- `application_nats_credentials` (seeds NKey + JWTs guardados): substituído pelo projeto de auth callout
  (`services/nats-auth`) — credenciais são emitidas, nunca guardadas.
- `application_sensor_values` (cache dos últimos N no Postgres): substituído pelo KV `LAST` do NATS.
- `devices.connection_status` / `last_heartbeat`: estado volátil fica em `evt.{org}.{device}` e no KV `LAST`,
  não em linhas do Postgres.
- o JWT HS256 próprio + senhas SHA-256 do zc8: substituídos pelo Better Auth (scrypt, sessões).

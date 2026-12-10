---
title: "Projeto do NATS (zc8)"
description: "O projeto original da camada NATS do zc8: subjects, streams, auth callout, fases."
---

Você está trabalhando no monorepo do zc8 (branch `develop`): serviços Go (`services/input/*`,
`services/output/*`, `packages/go-*` compartilhados, protobufs em `packages/proto`), API Bun/Elysia
(`apps/api`), web Next.js (`apps/web`), infraestrutura local em `infra/docker` e `infra/nats`.
Leia o `CLAUDE.md` primeiro.

O NATS de produção já está rodando (Kubernetes, NATS 2.15.2, 3 servidores, JetStream R3, autenticação
operator/JWT com auth callout). Os subjects, streams, contas e permissões dele são **fixos**: o código precisa
corresponder a eles. Arquivos de referência em `infra/nats/reference/`:

| Arquivo | O que é |
| --- | --- |
| `01-bootstrap-auth.sh` | operador, contas, chaves de assinatura por papel, usuários de serviço (`nsc`) — **a fonte da verdade das permissões** |
| `03-streams.sh` | streams e buckets KV — **a fonte da verdade do armazenamento** |
| `auth_callout.py` | auth callout de referência: o serviço Go `nats-auth` precisa se comportar exatamente como ele |
| `test_grants.py` | as 45 verificações de permissão que ele passa — porte-as como a suíte de aceitação |

**Objetivo por agora:** dados de qualquer entrada (ESP32 via NATS, MQTT, HTTP, gRPC, upload de arquivo do
cartão SD) são guardados de forma durável, decodificados uma vez, chegam às saídas e aos dashboards ao vivo, e
os comandos chegam aos dispositivos — tudo com a autenticação de produção, localmente com `docker compose up`.
Trabalhe nas fases do §10; cada uma precisa passar na sua verificação antes da próxima.

---

## 1. Fluxo de dados

```
ESP32 / dispositivos NATS ──publicação simples (sem espera)──┐
Adaptadores MQTT / HTTP / gRPC ──publicação + ack───────────┤
Serviço de upload do cartão SD ──publicação + ack───────────┤   (backfill, com limite de taxa)
                                                             ▼
                    JetStream INGEST   ingest.{org}.{device}    toda entrada como chegou, 48h
                                                │ consumidor pull durável "parser" (todas as réplicas o compartilham)
                                                ▼
                                             parser  ── decodifica uma vez ──┐
                                                                             ├─▶ JetStream DATA  telemetry.data.{org}.{team}.{device}
                                                                             ├─▶ core rt.{org}.{team}.{vis}.{device}   (ao vivo; não no backfill)
                                                                             ├─▶ core pub.{dashboard}.{widget}         (público; não no backfill)
                                                                             ├─▶ KV LAST {org}.{device} (≤1/s por dispositivo, só se mais novo)
                                                                             ├─▶ KV GAPS {org}.{device} (intervalos de sequência faltantes)
                                                                             └─▶ core evt.{org}.{device}.online|offline
DATA ──▶ saídas (consumidores pull duráveis: influxdb3, mqtt, http-push, grpc-push)

API ──▶ JetStream COMMANDS commands.{org}.{device} ──▶ dispatcher ──request──▶ cmd.{org}.{device} ──▶ o dispositivo responde
```

Por que esse formato:
- **Nada se perde entre uma entrada e o parser.** `ingest.>` é um stream do JetStream, então o servidor
  guarda até a publicação simples de um dispositivo. Os adaptadores esperam o ack do JetStream e só então
  confirmam para cima (HTTP `2xx`, MQTT `PUBACK` no QoS 1, gRPC OK). Se o parser estiver fora, os dados
  esperam no INGEST.
- **Duas cópias guardadas, escritas por serviços diferentes:** INGEST (como chegou, para reprodução e
  reprocessamento depois de uma correção de decodificador) e DATA (decodificado, o que as saídas leem).
- **Os serviços de entrada traduzem protocolos, o parser decodifica conteúdos.** Um novo modelo de
  dispositivo é um decodificador no parser; um novo transporte é um adaptador. Um nunca depende do outro.

## 2. Subjects (exatos)

Os tokens `{org}`, `{team}`, `{device}`, `{dashboard}` são **UUIDv7 escritos como 32 caracteres hexadecimais
minúsculos, sem hífens** (tokens de subject não podem conter pontos; uma forma em todo lugar). `{vis}` é
`t` (só o time), `o` (a organização inteira) ou `p` (público). Protobufs existentes que levam ids int64 os
mantêm como campos do conteúdo; os subjects sempre usam os UUIDs.

| Subject | Tipo | Quem publica | Quem lê | Conteúdo / cabeçalhos |
| --- | --- | --- | --- | --- |
| `ingest.{org}.{device}` | JetStream `INGEST` | dispositivos (simples), `adapters` (com ack) | parser (durável `parser`) | `IngestEnvelope` com `raw`; cabeçalho `Nats-Msg-Id: {device}-{seq}` (dispositivos) ou o `event_id` do envelope (adaptadores); cabeçalho `Zc8-Backfill: true` para dados do cartão SD |
| `telemetry.data.{org}.{team}.{device}` | JetStream `DATA` | parser | saídas, alertas, backfill da API (direct get) | `DecodedPayload`; o mesmo `Nats-Msg-Id` da entrada |
| `rt.{org}.{team}.{vis}.{device}` | core | parser | navegadores | conteúdo compacto para gráficos |
| `pub.{dashboard}.{widget}` | core | parser | visitantes públicos | o mesmo, só widgets de dashboards públicos |
| `commands.{org}.{device}` | JetStream `COMMANDS` | API | dispatcher (durável `dispatcher`) | `CommandEnvelope`; `Nats-Msg-Id` = id do comando, `Nats-TTL` = validade |
| `cmd.{org}.{device}` | core request-reply | dispatcher | dispositivo (responde uma vez) | `CommandEnvelope` → resposta `CommandAck` |
| `evt.{org}.{device}.{event}` | core | parser | dispatcher | JSON pequeno (`online`, `offline`) |
| `svc.{user}.{instance}` | JetStream `SVC` (memória, só o último) | todo serviço (`{user}` = o usuário NATS dele) | API (saúde dos serviços) | `ServiceEvent`, a cada 10s |
| `$KV.LAST.{org}.{device}` | KV `LAST` | parser | API (primeira pintura) | últimos valores |
| `$KV.GAPS.{org}.{device}` | KV `GAPS` | parser | API (o que os dispositivos precisam enviar) | intervalos de sequência faltantes |

Substitua todo uso de `telemetry.realtime.*` (web, API, `packages/go-infra/nats`) por `rt.*`, e toda
publicação direta no JetStream em `services/input/*` por uma publicação em `ingest.*`.
`telemetry.raw.*` não existe mais.

## 3. Streams e consumidores

Os streams são criados pelo `03-streams.sh` (operação), **nunca pelo código da aplicação**. Os serviços se
ligam a streams existentes e criam só os próprios consumidores duráveis; se um stream faltar, falhe com um
erro claro.

| Stream | Subjects | Armazenamento | Limites | Notas |
| --- | --- | --- | --- | --- |
| INGEST | `ingest.>` | arquivo R3 | 48h / 1GiB, msg ≤ 1MiB | dedup 2m |
| DATA | `telemetry.data.>` | arquivo R3 | 72h / 2GiB | dedup 30s, direct get |
| COMMANDS | `commands.>` | arquivo R3 | 1h / 64MiB | TTL por mensagem, dedup 2m |
| SVC | `svc.>` | memória R1 | 5m, 1 por subject | heartbeats |
| KV LAST / GAPS | — | memória R3 / arquivo R3 | 128MiB / 64MiB | |

- **Publicar com ack** (adaptadores, upload, parser → DATA, API → COMMANDS): publicação assíncrona
  com `Nats-Msg-Id`, limite de mensagens em voo (ex. 512), espere os acks, refaça os timeouts com o
  mesmo id (o dedup torna as tentativas seguras).
- **Consumidores:** **pull** duráveis, `AckExplicit`, ack só depois que o trabalho deu certo,
  `Nak(delay)` em erros transitórios, `MaxAckPending` e `AckWait` dimensionados para o trabalho. Nomes:
  `parser`, `dispatcher`, `out-influxdb3`, `out-mqtt`, `out-http-push`, `out-grpc-push`.
  Várias réplicas de um serviço compartilham um consumidor (é assim que dividem o trabalho).
- **Ordem:** a ordem por dispositivo não é garantida entre réplicas do parser; decodificadores e saídas
  dependem de timestamps e números de sequência, nunca da ordem de chegada.

## 4. Contas, usuários e permissões

Contas: `SYS` (operação), `AUTH` (callout + sentinela), `APP` (todos os dados; inquilinos isolados por
`{org}` nos subjects, garantido pelas permissões).

**Usuários de serviço** — arquivos `.creds` de longa duração, um por serviço, nunca compartilhados; cópia
exata do `01-bootstrap-auth.sh`:

| Usuário | Subscribe | Publish | Usado por |
| --- | --- | --- | --- |
| `parser` | `_INBOX.>` | `telemetry.>`, `rt.>`, `pub.>`, `evt.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `$JS.ACK.INGEST.>`, `svc.parser.>`, `$JS.API.>` | parser |
| `adapters` | `_INBOX.>` | `ingest.>`, `svc.adapters.>` | entradas MQTT/HTTP/gRPC, serviço de upload |
| `outputs` | `_INBOX.>` | `$JS.ACK.DATA.>`, `svc.outputs.>`, `$JS.API.>` | toda saída |
| `dispatcher` | `evt.>`, `_INBOX.>` | `cmd.>`, `$JS.ACK.COMMANDS.>`, `svc.dispatcher.>`, `$JS.API.>` | dispatcher |
| `api` | `_INBOX.>` | `commands.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `svc.api.>`, `$JS.API.>` | API |
| `admin` | tudo | tudo | só operação, nunca em um serviço |

`adapters` não tem `$JS.API`: pode publicar no INGEST e receber o ack, nada mais.
Se um serviço precisar de uma permissão que não está aqui, pare e escreva-a em
[Mudanças do NATS](/docs/pt-br/engineering/nats-changes/) (subject, por quê) em vez de contorná-la.

**Usuários que entram com um token** não têm creds. Eles se conectam com o **sentinela** (um JWT de usuário
bearer na `AUTH`, sem permissão alguma) mais um token em `auth_token`. O servidor envia cada login desses ao
**auth callout**, que devolve um JWT de usuário assinado pela **chave de assinatura com escopo** do papel; a
chave com escopo carrega as permissões, o callout só define as tags.

| Token | Quem | Papel | Tags | Permissões efetivas (da chave com escopo) |
| --- | --- | --- | --- | --- |
| `zd1_{device}_{secret}` | dispositivo | `device` | `org:{org}`, `device:{device}` | pub `ingest.{org}.{device}`; sub `cmd.{org}.{device}`; responder uma vez a um request; ≤ 4 subs, conteúdo de 64KiB |
| JWT NATS emitido pela API | usuário no navegador | `member` | `org:{org}`, `team:{t}` por time (ou `team:none`) | sub `rt.{org}.{team}.>`, `rt.{org}.*.o.>`, `rt.{org}.*.p.>`, `rt.*.*.p.>`, `_INBOX.>`; sem publicação |
| JWT NATS emitido pela API | owner/admin da organização | `orgadmin` | `org:{org}` | sub `rt.{org}.>`, `rt.*.*.p.>`, `_INBOX.>`; sem publicação |
| `zp1_{shareToken}` | visitante público | `public` | `dash:{dashboard}` | sub `pub.{dashboard}.>` |

**Callout (`services/nats-auth`, Go)** — porte o `auth_callout.py`: `nats.go`, `nats-io/jwt/v2`,
`nats-io/nkeys` (incluindo chaves curve). Queue group `auth-callout`, 2+ réplicas; decifre com a xkey
(cabeçalho `Nats-Server-Xkey`); segredo do dispositivo conferido por SHA-256 + comparação de tempo constante
contra o Postgres (cache de ~60s); validade de 24h para dispositivos, 1h para públicos, ≤ 15 min e nunca além
do token para usuários; responda um `authorization_response` (não um JWT de usuário solto) assinado pela chave
de assinatura da AUTH e criptografado de volta; qualquer erro → `"unauthorized"`; drene no SIGTERM. Um JWT de
usuário assinado por uma chave com escopo **não** pode conter permissões nem limites (o servidor o rejeita).

**Token do navegador.** `GET /api/nats/connect` (autenticado) devolve
`{ sentinelJwt, token, wsUrl }`. `token` é um JWT **EdDSA** de curta duração (≤ 15 min) emitido pela API só
para o NATS: `aud: "nats"`, `iss` = URL do app, `sub` = id do usuário, claim `activeOrganizationId`. O callout
o confere contra `GET /api/.well-known/jwks.json` e lê papel e times do Postgres. O JWT da sessão (hoje HS256
em `apps/api/src/db/auth.ts`, depois Better Auth) nunca vai para o NATS. Substitua `nats-credentials.ts` /
`nats-ws-auth.ts`.

## 5. Configuração de conexão (código idêntico, configuração diferente)

| Env | Produção | Compose local |
| --- | --- | --- |
| `NATS_URL` | `tls://nats.nats.svc:4222` | `nats://nats:4222` |
| `NATS_CREDS` | `/etc/nats/nats.creds` (Secret) | `/run/nats/<user>.creds` |
| `NATS_CA` | `/etc/nats-ca/ca.crt` (ConfigMap `nats-ca`) | vazio |
| `NATS_TLS_FIRST` | `true` | `false` |

Go: `nats.UserCredentials`, `nats.RootCAs` e `nats.TLSHandshakeFirst()` quando definidos; reconexão infinita
com jitter; `Name("<serviço>-<instância>")`; `Drain()` no SIGTERM. Bun: `@nats-io/transport-node`,
`@nats-io/jetstream`, `@nats-io/kv` (`tls: { handshakeFirst: true, caFile }` quando definidos). Coloque isso em
um helper por linguagem (`packages/go-infra/nats`, `apps/api/src/lib/nats.ts`); nenhum serviço monta o seu.

Fora do cluster, as URLs nunca são fixas no código:
- **Navegador:** `wss://${location.host}/nats` em produção; local
  `NEXT_PUBLIC_NATS_WS_URL=ws://localhost:4223`. `wsconnect` do `@nats-io/nats-core`, autenticadores = JWT
  sentinela + uma função de token que chama `/api/nats/connect` a cada reconexão. Primeira pintura pela API
  (KV LAST); navegadores não podem publicar, então nada de leituras de KV.
- **Dispositivos:** URL dada no provisionamento — `wss://zc8.example.com/nats` (padrão) ou
  `tls://zc8.example.com:4222` (TLS primeiro, SNI `zc8.example.com`); localmente `ws://<host>:4223` ou
  `nats://<host>:4222`.

## 6. Dispositivos: dados ao vivo pelo NATS

Cadastro do dispositivo (Postgres): id, organização, time, visibilidade `t|o|p`, `secret_sha256`, ativo. A API
cria o segredo, guarda o SHA-256 dele, mostra `zd1_{device}_{secret}` uma vez e entrega ao dispositivo a URL do
NATS, a URL de upload e o JWT sentinela.

1. Conecte (WebSocket: quadros binários; TCP: TLS primeiro em produção). Depois do `INFO`, envie
   `CONNECT {"verbose":false,"pedantic":false,"headers":true,"jwt":"<sentinel>","auth_token":"zd1_…","name":"<device>"}`.
2. `SUB cmd.{org}.{device} 1`.
3. Para cada lote (ex. a cada ~33 ms a 200 Hz — conte mensagens, não amostras):
   `HPUB ingest.{org}.{device}` com o cabeçalho `Nats-Msg-Id: {device}-{seq}` e um `IngestEnvelope` levando um
   `seq` por dispositivo sempre crescente. Sem esperar ack.
4. Escreva cada lote também no cartão SD; marque-o como enviado só pelo §7.
5. Ao receber `cmd…`: execute, publique um `CommandAck` no subject de resposta da mensagem.
6. PING a cada 30–60s; reconecte com backoff + jitter (1–30s).

`tools/device-sim` (Go): N dispositivos simulados fazendo exatamente isso, taxa configurável,
`--reply-commands`, `--drop` (pula sequências para criar lacunas), `--upload` (§7). É o substituto do ESP32 e o
teste de carga.

## 7. Dispositivos: backfill do cartão SD por HTTPS

Os arquivos vão por **HTTPS, não pelo NATS**: o `esp_http_client` é maduro no ESP32, um request por pedaço de
arquivo pode ser retomado, `2xx` é um "guardado" claro, e funciona através do Kong e da Cloudflare.

- **`services/input/upload` (Go, usuário NATS `adapters`)**: `POST /api/ingest/upload` (roteado pelo Kong em
  `/api`), cabeçalho `Authorization: Bearer zd1_…`, chave de idempotência `{device}-{firstSeq}-{lastSeq}`,
  corpo = um pedaço de arquivo (≤ 5 MB) no formato de registro do dispositivo.
  1. Confira o token do dispositivo (mesma regra do callout).
  2. Guarde o pedaço no S3 (Garage localmente: bucket `uploads`, chave
     `{org}/{device}/{firstSeq}-{lastSeq}`) — **depois** responda `201` (ou `200` se essa chave já existir). O
     dispositivo apaga o arquivo só depois do `2xx`.
  3. Um worker no mesmo serviço lê os pedaços guardados e publica cada registro em
     `ingest.{org}.{device}` com `Nats-Msg-Id: {device}-{seq}` e `Zc8-Backfill: true`, esperando os acks, com
     limite de taxa (ex. 500 msg/s por serviço, configurável); marca o pedaço como concluído.
- **Parser no backfill:** escreve DATA (as saídas e o InfluxDB recebem), atualiza o LAST só se for mais novo,
  tira o intervalo do GAPS e pula `rt`/`pub`.
- **O que enviar:** o parser mantém os intervalos faltantes no KV GAPS; o dispositivo pergunta
  `GET /api/devices/{id}/gaps` (token do dispositivo) depois de reconectar, ou recebe um comando
  `request_upload`. Duplicatas são inofensivas: o InfluxDB identifica um ponto por
  measurement + tags + timestamp.

## 8. Serviços

| Serviço | Onde | Faz |
| --- | --- | --- |
| `nats-auth` | `services/nats-auth` | o callout do §4 |
| `parser` | `services/parser` (reaproveita `go-parser`, `go-pipeline`) | consumidor `parser` no INGEST; dispositivo → time, visibilidade, perfil (Postgres, cache de 60s); decodifica; DATA, rt, pub, LAST, GAPS, evt; regras de backfill do §7 |
| adaptadores de entrada | `services/input/*` (existentes) | usuário NATS `adapters`; publicam `ingest.{org}.{device}` e confirmam para cima só depois do ack do JetStream |
| `upload` | `services/input/upload` | §7 |
| saídas | `services/output/*` (existentes) | consumidor no DATA, ack depois de escrever |
| `dispatcher` | `services/dispatcher` | consumidor `dispatcher` no COMMANDS → `Request(cmd…, 5s)`; ack no `CommandAck`; sem quem responda → `Nak(30s)` e nova tentativa imediata no `evt…online`; o TTL descarta comandos expirados |
| API | `apps/api` | `/api/nats/connect`, JWKS, provisionamento de dispositivos, endpoint de lacunas, comandos, LAST, saúde dos serviços |
| web | `apps/web` | `src/lib/nats-realtime.ts` → `rt.*`, novo fluxo de autenticação |

Todo serviço publica um `ServiceEvent` em `svc.{user}.{instance}` a cada 10s (ex. `svc.outputs.influxdb3-0`).

## 9. Docker compose local (`infra/docker/docker-compose.yaml`)

Autenticação de produção, sem TLS:

- **`nats-bootstrap`** (execução única; imagem com `nsc` ≥ 2.15, `jq`): copia
  `infra/nats/reference/01-bootstrap-auth.sh`, roda-o com `ACCOUNT_SERVER=nats://nats:4222` no volume
  `nats-keys` se estiver vazio, depois escreve ali o `auth.conf` (`operator`, `system_account`,
  `resolver: MEMORY`, `resolver_preload` — tudo do `out/values-auth.yaml` do script) ao lado dos arquivos
  `.creds`/`.nk`. As chaves nunca saem do volume.
- **`nats`** (`nats:2.15.2-alpine`): `infra/nats/nats.conf` em `/etc/nats/nats.conf`, `nats-keys` em
  `/etc/nats/keys`; JetStream (`store_dir /data`, 4G em arquivo, 256M em memória),
  `websocket { port: 4223, no_tls: true }`, `monitor_port: 8222`, `max_payload: 1MB`,
  `include "keys/auth.conf"` (relativo ao arquivo de configuração). Portas 4222, 4223, 8222.
  Healthcheck `wget -qO- http://localhost:8222/healthz?js-enabled-only=true`.
- **`nats-init`** (execução única, `natsio/nats-box:0.20.1`, creds de admin): roda o `03-streams.sh`. Os
  serviços dependem dele com `depends_on` e `condition: service_completed_successfully`.
- **`garage`** (ou MinIO) com o bucket `uploads` para o §7.
- `postgres` (existente) com as tabelas que o callout e o parser leem.
- `nats-auth` ×2, `parser` ×2, `upload`, `dispatcher`, `out-influxdb3`, `api`, `influxdb3` — cada um monta só o
  próprio arquivo de creds, somente leitura, com o env do §5.
- o `web` pode rodar na máquina (`pnpm dev`).

`docker compose up` é um comando; `docker compose down -v` volta a um estado limpo.

## 10. Fases e verificações

1. **NATS, autenticação, streams.** `nats --creds parser.creds stream ls` → COMMANDS DATA INGEST SVC;
   conexão anônima recusada; `adapters` não consegue chamar `$JS.API`.
2. **`nats-auth`.** Porte o `test_grants.py` para testes Go contra a stack do compose
   (`services/nats-auth/grants_test.go`); todas as 45 verificações passam (escopo de dispositivo, escopo de
   member/orgadmin/public, o INGEST guarda uma publicação simples de dispositivo, ack + dedup + negações dos
   `adapters`, consumidor do parser, TTL/dedup dos comandos, um callout que concede `pub >` é recusado).
3. **Parser.** device-sim → INGEST → DATA tem cada lote uma vez (reenviar o mesmo `seq` → continua uma vez);
   `rt` e LAST atualizam; `--drop` cria uma entrada no GAPS. Pare o parser, publique, ligue-o: tudo é processado.
4. **Adaptadores.** A entrada HTTP devolve `2xx` só depois do ack do JetStream; com o NATS parado devolve
   `503` e o cliente tenta de novo; nada se perde.
5. **Upload.** device-sim `--upload` envia os intervalos descartados; o GAPS esvazia; DATA e InfluxDB os têm;
   nenhum tráfego `rt` para backfill; repetir um upload não muda nada.
6. **Saídas.** `out-influxdb3` reiniciado no meio do fluxo: sem perda, sem duplicatas.
7. **Comandos.** dispositivo online confirma; dispositivo offline recebe quando volta; um expirado nunca é entregue.
8. **Navegador.** um membro vê gráficos ao vivo por `ws://localhost:4223`; a renovação do token na reconexão
   funciona; os subjects de outra organização são recusados.
9. **Reinicie o NATS** durante o device-sim: os serviços reconectam; toda mensagem confirmada é guardada.

## 11. Regras

- Subjects, streams e permissões daqui são fixos; proponha mudanças em
  [Mudanças do NATS](/docs/pt-br/engineering/nats-changes/) em vez de mudar o código ao redor deles.
- Nada de credenciais, seeds, `.creds`, `.nk` ou `auth.conf` gerado no Git.
- Um arquivo de creds por serviço; nenhum serviço usa `admin`.
- Nada de URLs do NATS fixas no código fora dos padrões de env do desenvolvimento local.
- Mantenha os protobufs existentes; acrescente campos em vez de novos envelopes.
- Atualize o `CLAUDE.md` (seção do NATS, fluxo de dados, variáveis de ambiente) no final.

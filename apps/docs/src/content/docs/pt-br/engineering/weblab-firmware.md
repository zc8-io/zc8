---
title: "Firmware do WebLab"
description: "O contrato de firmware das bancadas do WebLab."
---

Toda bancada do WebLab (nível de tanque, motor de passo, câmara térmica) é um ESP32 no NATS — a mesma
arquitetura de todos os outros dispositivos NATS daqui. A plataforma roda o simulador de cada bancada
(`apps/api/src/weblab/sim.ts`) até o ESP32 dela ser conectado; o simulador é a referência do que o laço de
controle do firmware faz.

```
navegador ─▶ apps/api (sessão + limites + epoch) ─▶ JetStream commands.{org}.{device} ─▶ dispatcher ─▶ cmd.{org}.{device} ─▶ ESP32
ESP32 ─▶ ingest.{org}.{device} ─▶ parser (go-parse devices/imt/weblab.go) ─▶ DATA ─▶ InfluxDB (histórico)
                                                                          └▶ rt.{org}.{team}.{vis}.{device} ─▶ apps/api ─▶ navegadores (SSE)
```

## Identidade e configuração
1. Cadastre o ESP32 no app Devices com o modelo da bancada: `weblab_tank`, `weblab_stepper` ou
   `weblab_thermal` (catálogo: `apps/api/scripts/seed-weblab.ts`), no time WebLab.
2. Emita a credencial NATS dele (Devices → o dispositivo → credencial): token `zd1_{device}_{secret}`,
   mostrado uma vez. O ESP32 faz login com ele (o `services/nats-auth` concede `ingest.{org}.{device}`
   e `cmd.{org}.{device}`).
3. No WebLab → a bancada → Configurações → "Roda em": ESP32 (NATS), e escolha o dispositivo.

## Leituras: ESP32 → plataforma
Publique em `ingest.{org}.{device}` (org/dispositivo como tokens de 32 hex) um IngestEnvelope com
`provider: "custom"` e `raw` = um quadro JSON por amostra do laço de controle, 2–10 por segundo:

```json
{ "t": 1794883323151, "e": 7, "v": { "level": 81.2, "sp": 120, "pump": 64.5, "reservoir": 250, "raw": 3100 } }
```

- `t` hora da amostra, Unix em ms (sincronizado por NTP); omita para usar a hora de chegada
- `e` o epoch da sessão de controle aplicado no momento (veja os comandos)
- `v` os valores do tipo (chaves abaixo); deixe uma chave de fora quando não se aplica (sem `sp` no modo
  manual, sem `target` no modo de velocidade)

| tipo | chave | unidade | sensor_type |
|---|---|---|---|
| tank | `level` | mm | `wl_level` |
| | `sp` | mm | `wl_setpoint` |
| | `pump` | % | `wl_effort` |
| | `reservoir` | mm | `wl_reservoir` |
| | `raw` | contagens | `wl_level_raw` |
| stepper | `angle` | ° (0–360) | `wl_angle` |
| | `target` | ° | `wl_setpoint` |
| | `speed` | rpm (com sinal, anti-horário < 0) | `wl_motor_speed` |
| | `current` | A | `wl_motor_current` |
| thermal | `temp` | °C | `wl_chamber_temp` |
| | `sp` | °C | `wl_setpoint` |
| | `heater` | % | `wl_effort` |
| | `element` | °C | `wl_heater_temp` |

## Comandos: plataforma → ESP32
Request em `cmd.{org}.{device}` (vindo do `services/dispatcher`), um CommandEnvelope:

```json
{ "command_id": "…", "org": "…", "device": "…", "name": "weblab.params",
  "args": { "epoch": "7", "params": "{\"sp\":150,\"mode\":\"pid\"}" }, "issued_at": "2026-11-17T14:00:00Z" }
```

- `params` é um objeto JSON com **só os parâmetros que mudaram**, já validados contra os limites do tipo
  pela apps/api (`apps/api/src/weblab/kinds.ts` — a lista de parâmetros, suas faixas, padrões e estado
  seguro). Aplique-os no laço em execução imediatamente.
- `epoch`: **ignore qualquer comando cujo epoch seja menor que o maior que você já aplicou.** O epoch
  sobe toda vez que o controle muda de mãos; é isso que torna inofensivo o comando atrasado de um
  controlador revogado. Informe o epoch em que você roda em todo quadro (`e`).
- Responda no subject de resposta do request com um CommandAck: `{"command_id": "…", "ok": true,
  "acked_at": "…"}` (ou `"ok": false, "error": "…"`) — CommandAck do `packages/go-proto`. Os comandos expiram
  depois de 15 s no JetStream; um setpoint expirado nunca é tentado de novo.
- **Estado seguro**: quando uma sessão termina, a plataforma envia os parâmetros seguros do tipo com um novo
  epoch (tank: bomba desligada; stepper: driver desabilitado; thermal: aquecedor desligado, ventilador
  ligado). O firmware também deve ir para esse estado sozinho se ficar sem NATS por mais de ~30 s.

### Parâmetros por tipo (de kinds.ts)
- **tank** — `mode` manual|onoff|pid, `sp` 0–290 mm, `kp` 0–100, `ti` 0–600 s (0 = sem I), `td`
  0–60 s, `T` 0,1–10 s, `hyst` 0–50 mm, `manual` 0–100 %, `a`, `b` (nível = a·raw + b), `drain` bool
- **stepper** — `mode` position|speed, `enable` bool, `target` 0–360 °, `rpm` 1–120, `dir` cw|ccw,
  `acc` 5–600 rpm/s, `micro` "1"…"32"
- **thermal** — `mode` manual|pid, `sp` 25–70 °C, `kp` 0–100, `ti` 0–2000 s, `td` 0–300 s, `T`
  0,5–10 s, `manual` 0–100 %, `fan` bool

Ao ligar, o ESP32 começa no estado seguro. Quando uma sessão começa, a plataforma envia o conjunto completo
de parâmetros atuais com o novo epoch, então a bancada sempre roda exatamente o que a página mostra.

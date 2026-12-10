---
title: "Recarga de veículos elétricos (OCPP)"
description: "O CSMS do zc8 para carregadores OCPP 1.6J e 2.0.1."
---

> **Situação em 2026-11-26**: as fases 1-3 estão construídas (1.6J, 2.0.1 com Security Profiles 1-2, smart charging, o relatório de VE);
> backlog (2026-11-30, em espera até ser pedido): Security Profile 3 (certificados de cliente), fase 4 (OCPI, CitrineOS, modo proxy) e pagamentos. A fase 1 está construída -- `services/input/ocpp` (CSMS, OCPP 1.6J), o esquema `ev` e o
> app **xEV Charging** (`/{org}/ev`). Veja a D60 para o que existe; este arquivo continua sendo o plano das fases seguintes.
> Uma mudança em relação ao plano abaixo: o enquadramento OCPP-J é escrito à mão sobre `gorilla/websocket` (já no
> workspace) em vez de `ocpp-go`, e a senha do carregador tem 20 letras/dígitos sem prefixo (o que as páginas
> de configuração dos carregadores aceitam).

## O que queremos

Carregadores de veículos elétricos (EVSE) viram dispositivos do zc8 como qualquer sensor: estado e energia ao
vivo nos mapas, no Energy Center e nos alertas, sessões de recarga por usuário/time, comandos remotos e, depois,
smart charging respeitando o limite de potência do prédio. Os carregadores que compramos falam **OCPP** (Open
Charge Point Protocol, Open Charge Alliance); a maioria dos modelos no mercado brasileiro hoje fala **OCPP 1.6J**,
os mais novos **2.0.1**, e o **2.1** (jan 2025) traz recarga bidirecional/V2G e controle de DER.

## A analogia com o ChirpStack

| LoRaWAN | Recarga de VE |
| --- | --- |
| Dispositivo final | Carregador (charge point / charging station), um ou mais conectores |
| Network server (ChirpStack, ThingPark) | CSMS -- Charging Station Management System |
| O zc8 espelha o LNS e encaminha os uplinks (D30/D53) | O zc8 roda ele mesmo um CSMS pequeno, **ou** lê um externo |
| Quadro LoRaWAN -> decodificador no parser | `MeterValues` do OCPP -> decodificador no parser (as grandezas são definidas na especificação, não bytes de fabricante) |

Então, como no LoRaWAN, duas formas de entrada -- e o núcleo do zc8 trata as duas como um só modelo (tabelas `ev.*`, o mesmo app):

1. **CSMS embutido e leve** -- `services/input/ocpp` (Go). Os carregadores se conectam direto ao zc8.
2. **Integrações** com um CSMS que outra pessoa roda -- o ThingPark da recarga de VE:
   - **OCPI 2.2.1** (o protocolo de roaming que toda plataforma CPO séria expõe): o zc8 lê locais/estado dos
     EVSE, sessões e CDRs. Principalmente leitura; início/fim remoto por comandos OCPI.
   - **CitrineOS** (LF Energy, código aberto, OCPP 2.0.1 + 1.6): pela API dele, quando uma organização já o roda.
   - **Modo proxy** (depois): carregador -> zc8 -> o CSMS do operador; o zc8 repassa cada quadro nos dois sentidos e
     vê todo o tráfego, então uma organização mantém o CSMS comercial e ainda recebe os dados do zc8.

## Por que construir um CSMS pequeno em Go em vez de embutir um existente

- **SteVe**: Java + MySQL, só OCPP 1.6 -- a opção legada.
- **CitrineOS**: moderno e completo, mas Node + Postgres + Hasura (+ broker de mensagens/servidor OCPI opcionais):
  uma segunda plataforma para operar. Vale integrar, não embutir.
- **O padrão do zc8 já está provado**: `services/input/lns` e a ponte da DJI (D53/D54) são serviços Go pequenos
  que falam um protocolo externo, escrevem estado no Postgres, publicam leituras em
  `ingest.{org}.{device}` e recebem comandos pelo NATS. Um serviço OCPP tem o mesmo formato, roda no
  `services/edge` em um Raspberry Pi e não precisa de banco nem broker novos.
- **Biblioteca**: `github.com/lorenzodonini/ocpp-go` (MIT): OCPP 1.6J (+ extensão de segurança) e 2.0.1 sobre
  WebSocket; o 2.1 ainda não está lá (gocpp é uma alternativa que diz suportar o 2.1). A biblioteca cuida do
  enquadramento e da validação das mensagens; o zc8 escreve só os handlers.

## Arquitetura (CSMS embutido)

```
carregador ──wss://{PUBLIC_URL}/ocpp/{chargePointId}──▶ edge (Caddy) ──▶ services/input/ocpp (N réplicas)
   Basic auth: chargePointId + senha zoc1_ (Security Profile 1/2; certificados de cliente = Profile 3, depois)
      │ BootNotification   -> fabricante/modelo/firmware nos metadados do dispositivo
      │ Heartbeat / socket -> presença (fleet.agent_events, D50) -> app SRE, modo de alerta agent_offline
      │ StatusNotification -> ev.connectors (Available/Preparing/Charging/SuspendedEV/Faulted...) + evt.*
      │ Start/StopTransaction (2.0.1: TransactionEvent) -> ev.sessions (medidor no início/fim, kWh, idTag)
      │ Authorize          -> ev.id_tags (cartões RFID -> usuários; lista local enviada ao carregador)
      │ MeterValues        -> ingest.{org}.{device} (provider "ocpp") -> parser -> DATA / rt / InfluxDB
      ▼
NATS ocpp.cmd.{charger}: a réplica que tem o socket daquele carregador se inscreve enquanto ele está conectado
(sem queue group), então a apps/api publica um comando sem saber qual réplica o tem -- como dji.cmd.*.
```

- **Decodificador no parser** `packages/go-parse/devices/ocpp`: grandezas OCPP -> `sensor_type`s:
  `Energy.Active.Import.Register` -> energia (Wh), `Power.Active.Import` -> potência (W), `Current.Import`
  por fase, `Voltage`, `SoC` (%), `Temperature`; conector = `device_index`. O contexto `Sample.Periodic` vs
  `Transaction.Begin/End` fica como tag. Um decodificador para todo carregador OCPP (como o `dji` para aeronaves).
- **Catálogo**: conectividade `ocpp` (novo `device_type`); fabricantes/modelos por carregador (número de conectores,
  potência máxima, versão OCPP). O formulário de Novo dispositivo (D55) para um modelo OCPP pede o charge point id,
  cria a senha uma vez e mostra a URL + credenciais para digitar na página de configuração do carregador.
- **Comandos** (o padrão do motor de comandos da D33, auditado em `ev.commands`): RemoteStart/Stop, Reset,
  UnlockConnector, ChangeAvailability, TriggerMessage, Get/ChangeConfiguration, SetChargingProfile;
  UpdateFirmware depois. Nunca um comando que um usuário não aprovou; os conteúdos são mensagens da especificação, não bytes.
- **App** `ev` (`/{org}/ev`, app da organização, concessões da D43): carregadores em mapa/lista com o estado ao vivo dos
  conectores, sessões (quem, kWh, duração, estimativa de custo), cartões RFID, energia por time/usuário; comandos para operadores.
- **SRE**: carregadores conectados/offline, conectores em falha, transações travadas, vencimento de certificados -> verificações da D56.

## Smart charging (fase 3)

Um job do líder lê o medidor principal do local (Energy Center, D23/D46) e a potência dos carregadores, e mantém a
soma abaixo de um limite configurado enviando `SetChargingProfile` (TxDefaultProfile / limites por transação)
-- com um perfil seguro de reserva guardado no carregador para quando o zc8 estiver inacessível.

## Fases

1. **CSMS embutido, OCPP 1.6J**: Boot, Heartbeat, Status, MeterValues, Start/StopTransaction, Authorize;
   início/fim remoto, reset, destravar; decodificador; esquema `ev`; formulário de Novo dispositivo; verificações do SRE; `tools/ocpp-sim`
   (simulador de carregador, como o `tools/device-sim`) para testes e carga.
2. **OCPP 2.0.1** + Security Profiles 2/3, TriggerMessage, telas de configuração, estado de firmware.
3. **Smart charging** com o Energy Center.
4. **Integrações**: cliente OCPI 2.2.1, conector CitrineOS, modo proxy.
5. **OCPP 2.1** (V2G/bidirecional, DER) quando a biblioteca suportar.

Pagamentos/cobrança de roaming ficam fora de escopo até serem pedidos (tarifas/CDRs do OCPI são a porta).

## Hardware da fase 1 (2026-11-26)

| Carregador | O que é | OCPP | Notas para o zc8 |
| --- | --- | --- | --- |
| **ABB Terra AC W22** | Wallbox AC de 22 kW, um conector Tipo 2 | **1.6J** (JSON sobre WebSocket; *OCPP 1.6 Implementation Overview* da ABB) | Vem apontado para a nuvem ChargerSync da ABB; trocado para um servidor OCPP de terceiros (URL + id + senha do zc8) no app TerraConfig da ABB. Atualizações de firmware podem passar pelo OCPP. Um problema conhecido: firmware **≤ 1.8.21** responde mal quando um CSMS detecta as grandezas automaticamente -- o zc8 define `MeterValuesSampledData` explicitamente (energia, potência, corrente, tensão) em vez de sondar. |
| **ABB EVLunic Pro M** (mestre) + **Pro S** (escravos) | Wallboxes AC em uma *rede local de recarga*: os escravos alcançam o mestre por um roteador/switch; o mestre faz o **gerenciamento local de carga** | 1.6J (seção do manual "OCPP backend") | Só o Pro M pode ser mestre. A confirmar no local, pelo manual de configuração: se cada Pro S abre a própria conexão OCPP ou se o mestre fala pela rede (vários conectores/estações atrás de uma conexão). O CSMS embutido trata as duas formas. Enquanto o mestre balanceia localmente, o zc8 não deve brigar com ele usando `SetChargingProfile` -- o smart charging (fase 3) ou define o limite do local no mestre ou fica desligado para essa rede. |

Então a fase 1 é **só OCPP 1.6J**, e o primeiro teste é o Terra AC W22 (um carregador, um conector, a
implementação documentada), depois a rede EVLunic.

## Perguntas em aberto (necessárias antes da fase 1)

- EVLunic: cada Pro S se conecta ao CSMS, ou só o Pro M? (O manual dele, "OCPP backend" / "Load
  management in the local charging network".) Versões de firmware de todas as unidades.
- Como eles chegam ao zc8 (Wi-Fi/Ethernet/4G)? A URL do CSMS precisa ser alcançável por eles (`PUBLIC_URL`, TLS:
  `wss://`; Security Profile 1 = Basic auth sobre TLS).
- Cartões RFID: um por usuário? Compartilhados com o controle de acesso / crachás do Warehouse?
- Manter o ChargerSync (a nuvem da ABB) em paralelo? O OCPP 1.6 permite um CSMS por carregador -- o modo proxy
  do zc8 (fase 4) é o jeito de manter os dois.

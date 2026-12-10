---
title: "Agentes de TV (gateways de vídeo)"
description: "Como os gateways MediaMTX, o zctv-agent e a apps/api funcionam juntos."
---

Câmeras RTSP chegam aos navegadores por **gateways de vídeo**. Um gateway é um **MediaMTX** mais o seu
sidecar **zctv-agent** (`services/zctv-agent`), sempre compartilhando o localhost. Podem existir vários
gateways: na própria stack da plataforma, em uma máquina em um rack do campus ao lado das câmeras, ou como
pods no Kubernetes. Todos funcionam do mesmo jeito.

```
                      ┌──────────────── um gateway (pod / par no compose / máquina) ────────────┐
câmera ─RTSP (LAN)──▶ │ MediaMTX  ◀─API de controle (127.0.0.1:9997)─  zctv-agent ──HTTPS de saída┼──▶ apps/api
                      │   │  hook de auth (127.0.0.1:9996) ──────────▶   ▲                          │    POST /api/tv/agent/sync
                      └───┼─────────────────────────────────────────────┼──────────────────────────┘    (long-poll: caminhos + chave de assinatura)
navegador ◀─WebRTC UDP/TCP 8189, WHEP 8889 / HLS 8888 (TLS no Ingress/edge)┘
navegador ──GET …/cameras/:id/play──▶ apps/api: verifica quem assiste, assina um token com a chave daquele gateway
```

- **A apps/api nunca se conecta a um gateway.** O agente só faz conexões de saída, com long-poll em
  `POST /api/tv/agent/sync` usando o seu token (`ztv1_…`). A resposta traz os caminhos dele
  (`cam/{id da câmera}`, origens RTSP decifradas, puxadas sob demanda via TCP) e a chave de assinatura do
  gateway. Uma mudança de câmera acorda o poll na hora. Depois de cada poll o agente faz os caminhos `cam/*`
  do MediaMTX corresponderem à lista, então um MediaMTX reiniciado os recupera em um poll.
- **O agente é o hook de autenticação do MediaMTX.** Para ler, quem assiste precisa de um token de reprodução
  assinado com a chave *deste* gateway para *aquele* caminho (4 h, na query da URL). Publicar só é permitido
  em `pub/*`, com um token de publicação, para câmeras que enviam. A API de controle só é acessível pelo
  localhost. Nenhuma chamada volta à apps/api por espectador, e uma chave vazada abre só as câmeras daquele gateway.
- **Se a apps/api cair**, o agente mantém os últimos caminhos e a última chave que tinha, então quem já tem
  token continua assistindo.
- **Qual gateway leva uma câmera** (`apps/api/src/media/gateways.ts` `assign`):
  1. O gateway fixado na câmera, se houver.
  2. Senão, um dos gateways da própria organização.
  3. Senão, um gateway compartilhado (da plataforma).

  Dentro de um grupo, um hashing rendezvous ponderado sobre o id da câmera escolhe, dando preferência a
  gateways cujo agente se apresentou nos últimos 90 s. A parcela de cada gateway segue o **peso de
  capacidade** dele (1-100, definido no formulário). Acrescentar um gateway move só as câmeras que ele
  passa a ganhar, mais ou menos a parcela dele, e nunca troca câmeras entre os outros. Quando um gateway
  para, só as câmeras dele se movem (failover), e voltam quando ele volta.

## No NATS (D74)

Desde o zctv-agent 0.4.0 o agente também se conecta ao NATS, como o kiozc-agent faz para as TVs. A primeira
resposta do sync HTTPS diz onde está o NATS; o agente então entra com o mesmo token do gateway (`ztv1_`),
que o services/nats-auth transforma numa identidade limitada aos subjects daquele gateway:

| Subject | Direção | O quê |
| --- | --- | --- |
| `zctvapi.{gw}.config` | agente → apps/api | "me mande minha configuração" (ao conectar, no `resync`) |
| `zctv.{gw}.config` | apps/api → agente | a configuração: paths, chave de assinatura, câmeras a observar, endereços públicos; enviada de novo a cada mudança |
| `zctv.{gw}.hb` | agente → apps/api | a cada 15 s: versões, tempo no ar, paths, último erro; marca o agente online/offline (SRE, eventos da frota) |
| `zctv.{gw}.rd` | agente → apps/api | leituras das câmeras (alcançável, eventos) -> `ingest.{org}.{device}` |
| `zcmd.{gw}` | apps/api → agente (request-reply) | `status`, `resync`, `restart`, `probe` (ler uma câmera na rede do agente), `discover` (ONVIF WS-Discovery) |

`{gw}` é o id do gateway em 32 hex. Enquanto o NATS está inalcançável o agente volta ao long-poll HTTPS e ao
endpoint de leituras, então um gateway cuja rede bloqueia o NATS continua tocando as câmeras; só os comandos
(e com eles a busca na rede e a leitura de câmera pelo agente) precisam do NATS. `NATS_URL` no agente
substitui o endereço que o apps/api informa (NATS do cluster ou do compose); `NATS_DISABLED=true` o mantém
no HTTPS.

**Endereços públicos.** Os endereços por onde a mídia WebRTC de quem assiste alcança um gateway (IP da rede
local, IP público ou nome DNS) são definidos no formulário do gateway no zc8; o agente aplica no MediaMTX
(`webrtcAdditionalHosts`), então uma máquina que muda de IP se corrige na plataforma. Vazio: o
`MEDIA_PUBLIC_HOSTS` da própria máquina.

**Encontrar câmeras.** "Procurar câmeras na rede" em Dispositivos › Novo dispositivo pede a um agente online
uma busca ONVIF WS-Discovery (multicast no próprio segmento de rede: rode o agente com rede do host, como o
`gateway-compose.yaml` faz; a VM do Docker Desktop não está na rede local). "Ler do dispositivo" também é
feito pelo agente quando há um online, e pelo apps/api caso contrário.

## Gerenciando um agente pelo zc8 (D77)

Tudo passa pelo link NATS do agente; nada precisa alcançar o gateway.

- **Configurações do MediaMTX** -- o campo JSON do formulário do gateway: uma lista permitida (nível de log,
  timeouts, tamanhos de fila e UDP, transportes RTSP, variante e segmentos HLS, timeouts WebRTC). O agente
  aplica só o que difere, reaplica depois de um restart do MediaMTX e devolve o valor do próprio MediaMTX
  quando uma chave é removida. Algumas chaves reiniciam os listeners do MediaMTX (quem assiste reconecta em
  segundos).
- **Logs** -- as últimas 2000 linhas do agente, e as do MediaMTX quando `MEDIAMTX_LOG_FILE` aponta para uma
  pasta compartilhada pelos dois contêineres (os arquivos compose e o chart Helm montam um tmpfs de 16 MB
  em `/logs`). Credenciais em URLs são mascaradas.
- **Atualização** -- gere uma versão com `services/zctv-agent/release.sh` (Linux amd64/arm64/armv7 + um
  `manifest.json` com o SHA-256 de cada arquivo), hospede onde a API alcance e defina
  `media.agentManifestUrl` em Administração > Configurações. "Atualizar para x.y.z" envia ao agente o
  arquivo da plataforma dele; ele baixa pela própria API, confere o checksum, guarda em `STATE_DIR` (um
  volume) e reinicia nele. A cada início roda o mais novo entre o binário da imagem e o guardado, então uma
  imagem mais nova continua ganhando.

## SRT (D78)

O MediaMTX escuta SRT em UDP 8890. Dê ao agente a sua **URL SRT** (o que os emissores alcançam, por exemplo
`srt://203.0.113.10:8890`) e então:

- **Enviar para dentro** -- adicione um stream do tipo **SRT** no app TVs e abra os links "SRT": o link de
  publicação (`streamid=publish:pub/{stream}:zc8:{token}`) vai no encoder, no OBS (transmissão
  personalizada) ou no vMix. O token vale um ano; uma nova chave de assinatura no agente o revoga.
- **Ler para fora** -- todo stream daquele agente ganha um link de leitura (`read:{path}:zc8:{token}`,
  4 h) para o OBS/vMix.

## Escala

Um gateway é um MediaMTX. Sessões WebRTC são UDP com estado, então um gateway nunca é um conjunto de réplicas.
Para escalar, acrescente gateways. O zc8 distribui as câmeras em cada grupo, ou você fixa uma câmera no
gateway da rede local dela. A capacidade depende de câmeras × espectadores: o MediaMTX não transcodifica, só
encaminha pacotes, então uma VM pequena dá conta de dezenas de câmeras 1080p com alguns espectadores cada.
Para uma audiência muito grande em uma câmera, sirva o HLS alternativo por uma CDN (planejado, não construído).

## Configurando um

Vá em Administração > Integrações > **Agentes de TV** (os da organização) ou Plataforma > **Agentes de TV**
(compartilhados) e clique em Adicionar. Preencha as URLs que os navegadores usam para WHEP e HLS e copie o
token. Ele é mostrado uma vez; "Novo token" o substitui.

| Onde | Como |
|---|---|
| Desenvolvimento local | `infra/docker`, perfil `media`: `mediamtx`, `zctv-agent` (`network_mode: service:mediamtx`; se o MediaMTX reinicia, o agente sai depois de 30 s e o Docker o reinicia no namespace novo), `rtmp-ingest`. Token em `infra/docker/.env` (`ZCTV_TOKEN`), endereço da rede local em `MEDIA_PUBLIC_HOSTS`. Portas no host: 8889 WHEP, 8890 HLS (a 8888 é do influxdb3-explorer localmente), 8189 UDP/TCP mídia, 8554 RTSP, 1935 RTMP; o edge também serve `/media/rtc` e `/media/hls`. |
| zc8 em uma máquina | `deploy/node`, perfil `media`: os mesmos três contêineres; WHEP/HLS pelo edge (`{PUBLIC_URL}/media/rtc`, `/media/hls`, para irem pelo HTTPS do site), 8189 UDP/TCP e 1935 publicadas. |
| Uma máquina na rede do campus | `gateway-compose.yaml` + `mediamtx.yml` (servidos em `/docs/files/media/`) + um `.env` (`ZC8_API_URL`, `ZCTV_TOKEN`, `MEDIA_PUBLIC_HOSTS`). Os mesmos três contêineres na rede da máquina. Os espectadores precisam alcançar a 8189 UDP/TCP (abra no firewall, ou use TURN), e 8889/8888 diretamente ou por um edge. |
| Kubernetes | O chart Helm: uma entrada por gateway em `media.gateways` -- um pod com MediaMTX + agente + entrada RTMP, `Recreate`; um LoadBalancer (ou `hostNetwork` em um nó com `nodeSelector`) para a 8189 e a 1935, um Ingress para WHEP/HLS ([Gateways de vídeo](/docs/pt-br/production/kubernetes/media/)). O Secret do token é criado à mão: `kubectl create secret generic media-<gw>-token --from-literal=token=…`. |

**Endereço de mídia do WebRTC.** O navegador precisa alcançar a UDP (ou TCP) 8189 em um endereço listado em
`MTX_WEBRTCADDITIONALHOSTS` do MediaMTX: o IP público ou nome DNS da máquina, ou o IP do LoadBalancer.
Espectadores atrás de NATs ou firewalls restritos também precisam de um servidor TURN. Defina-o nos servidores
ICE do gateway no zc8, ou em `MEDIA_ICE_SERVERS` como padrão da plataforma.

## Câmeras que enviam

Câmeras que enviam (um celular, uma ESP32-CAM, um encoder com publicação RTSP/WHIP) publicam em
`pub/{name}` em um gateway com um token de publicação (`publishToken` em gateways.ts). Um cadastro de câmera
pode então puxar `rtsp://127.0.0.1:8554/pub/{name}`: o MediaMTX lê a si mesmo, e o agente permite leituras
de `pub/*` pelo loopback. O teste de ponta a ponta de 2026-11-17 usou esse caminho: uma câmera falsa do Chrome
headless via WHIP, assistida no app Câmeras via WebRTC. Ainda falta construir: um endpoint e uma tela que
emitam tokens de publicação por câmera.

---
title: Agentes de TV (gateways de vídeo)
description: MediaMTX + zctv-agent para câmeras e drones (WebRTC, LL-HLS), e entrada RTMP para os apps da DJI.
---

Um **gateway de vídeo** é o MediaMTX mais o sidecar `zctv-agent` do zc8. Câmeras (RTSP, puxadas ou
enviadas) e drones (RTMP) entram; os navegadores assistem por WebRTC (WHEP), com LL-HLS como alternativa. A
API nunca fala com o MediaMTX: o agente consulta a API (long-poll) pelos caminhos das câmeras e pela chave
de assinatura, e responde ao hook de autenticação do MediaMTX. Testado com **MediaMTX 1.21.3**.

## O mesmo gateway em todo lugar

Um gateway é sempre os mesmos três contêineres compartilhando uma rede: o **MediaMTX**, o **zctv-agent**
do zc8 e a **entrada RTMP** para os apps da DJI. Eles usam um único `mediamtx.yml` (fonte: `infra/mediamtx/`;
um teste no `services/zctv-agent` falha se uma cópia divergir).

| Onde | Como | Os navegadores chegam ao WHEP/HLS em |
|---|---|---|
| Desenvolvimento local | `infra/docker`, perfil `media` | `http://localhost:8889` / `:8890`, ou o edge em `/media/rtc`, `/media/hls` |
| zc8 em uma máquina | `deploy/node`, perfil `media` ([Docker Compose](/docs/pt-br/production/docker-compose/#câmeras-gateway-de-vídeo)) | o edge: `https://<seu-zc8>/media/rtc`, `/media/hls` |
| Uma máquina perto das câmeras | o `gateway-compose.yaml` abaixo (rede da máquina) | os próprios nomes dela, ou um edge na frente |
| Kubernetes | o `media.gateways` do chart (abaixo) | um Ingress por gateway (`whepHost`, `hlsHost`) |

## Em uma máquina perto das câmeras

Para câmeras na rede de um prédio ou de um campus remoto: uma máquina pequena ali puxa cada câmera uma vez
pela rede local. Ela só se conecta para fora, até o zc8, então funciona atrás de NAT. Os espectadores
precisam alcançar as portas 8889, 8888 e 8189 dela.

```bash
curl -fsSO "$DOCS/files/media/gateway-compose.yaml"
curl -fsSO "$DOCS/files/media/mediamtx.yml"
# .env: ZC8_API_URL, ZCTV_TOKEN, MEDIA_PUBLIC_HOSTS, ZC8_REGISTRY, ZC8_VERSION (veja o cabeçalho do arquivo)
docker compose -f gateway-compose.yaml up -d
```

```yaml file=media/gateway-compose.yaml
```

## No Kubernetes

Cada entrada em `media.gateways` no chart gera um Deployment MediaMTX + zctv-agent (uma réplica,
`Recreate`: WebRTC é UDP com estado), um Service ClusterIP para WHEP/HLS atrás do ingress e um Service
LoadBalancer para a mídia WebRTC (UDP/TCP 8189) e o RTMP — ou `hostNetwork: true` em bare metal sem load
balancer.

```yaml
media:
  mediamtxImage: bluenviron/mediamtx:1.21.3
  gateways:
    - name: k8s-a
      publicHosts: "203.0.113.10"          # o endereço que os navegadores alcançam para UDP/TCP 8189
      loadBalancerIP: "203.0.113.10"
      whepHost: rtc-k8s-a.zc8.exemplo.edu.br
      hlsHost: hls-k8s-a.zc8.exemplo.edu.br
```

Para cada gateway:

1. No zc8, **Administração › Agentes › Agentes de TV › Adicionar agente de TV**, com as URLs WHEP/HLS acima; copie o token do
   gateway (mostrado uma vez).
2. Guarde-o: `read -rs T && kubectl -n zc8 create secret generic media-k8s-a-token --from-literal=token="$T"; unset T`
3. Acrescente a entrada em `media.gateways` e rode `helm upgrade`.

## Escala: quantos gateways, e onde

Um gateway nunca transcodifica: ele repassa pacotes. A carga dele é **taxa de entrada + taxa de saída**,
não o número de câmeras cadastradas. As câmeras são puxadas **sob demanda**: uma câmera que ninguém está
assistindo não custa nada. Então dimensione um gateway pelo que é assistido ao mesmo tempo:

| | Valor típico | Por gateway (2 vCPU, 1 Gbit/s) |
|---|---|---|
| Uma câmera 1080p H.264 | 2–4 Mbit/s | — |
| Câmeras ao vivo sendo assistidas (puxadas) | entrada = câmeras × taxa | ~100 |
| Sessões de espectadores | saída = espectadores × taxa | ~200 (≈ 600 Mbit/s a 3 Mbit/s) |

São pontos de partida, não limites medidos. Cada gateway reporta os totais dele ao Prometheus (o `/metrics`
do agente, sem ids de câmera; PodMonitor `zc8-media`), mostrados na linha **Video gateways** do dashboard
*zc8 overview*: câmeras ao vivo, espectadores, tráfego de entrada e de saída. O alerta
`Zc8MediaGatewayBusy` dispara acima de uns 600 Mbit/s de saída por 15 minutos, que é a hora de acrescentar
um gateway.

**Onde pôr os gateways:**

- **Perto das câmeras** quando elas estão na rede local de um local (um prédio, um campus remoto). Um
  gateway ali puxa cada câmera uma vez pela rede local, e só os fluxos dos espectadores atravessam a WAN.
  Fixe as câmeras do local nele (o campo *Gateway* da câmera). No Kubernetes, use um `nodeSelector` com
  `hostNetwork: true` em um nó dessa rede. Senão rode o `infra/mediamtx/gateway-compose.yaml` em uma máquina
  pequena ali.
- **No cluster** para câmeras alcançáveis de qualquer lugar, câmeras que enviam e drones. Acrescente
  entradas em `media.gateways`; o zc8 distribui as câmeras automáticas da organização entre eles na proporção do
  **peso de capacidade** de cada gateway (no formulário dele: dê um peso maior a um pod maior). Acrescentar
  um gateway move para ele só mais ou menos a parcela dele. Quando um para de se reportar (90 s), só as
  câmeras dele vão para os outros.
- **Por organização ou compartilhado**: um gateway criado nas Integrações de uma organização leva só as
  câmeras dela; um criado no console da plataforma é um pool compartilhado, usado quando a organização não
  tem gateway próprio.

Um gateway **nunca é um conjunto de réplicas**: as sessões WebRTC são UDP com estado, presas a um pod,
então cada gateway é o próprio Deployment, com uma réplica e o próprio endereço. Escale *para fora*
acrescentando entradas, e *para cima* dando a um gateway mais CPU/rede (`resources` por entrada).

## Formatos das câmeras

O que a câmera envia passa sem mudança, então o navegador precisa conseguir decodificá-lo:

| A câmera envia | WebRTC (baixo atraso) | LL-HLS (alternativa) |
|---|---|---|
| H.264 por RTSP/RTSPS (a maioria das câmeras IP) | todo navegador | todo navegador |
| H.265/HEVC | Safari; Chrome/Edge só com suporte de hardware | Safari; Chrome/Edge com suporte de hardware |
| MJPEG, ou snapshots por HTTP | não | não |
| Áudio AAC | o vídeo toca, o áudio não | toca |

Configure as câmeras em **H.264** (perfil main ou high) no sub-stream para as visualizações ao vivo, de
preferência 720p–1080p a 10–15 fps e 1–3 Mbit/s. Deixe H.265 e 4K para a gravação na câmera ou no NVR. O
zc8 ainda não transcodifica: uma câmera que só envia MJPEG ou H.265 precisaria de um passo de ffmpeg por
caminho, que custa cerca de um núcleo de CPU por fluxo 1080p enquanto alguém assiste.

Fontes que o gateway aceita: RTSP/RTSPS puxado (câmeras, canais de NVR), RTSP/WHIP enviado para `pub/*`
com um token de publicação (encoders, celulares, ESP32-CAM), e RTMP dos apps da DJI pela entrada abaixo.

## O que importa para o WebRTC

- **O endereço entregue aos navegadores precisa ser alcançável**: `publicHosts` (os hosts ICE adicionais
  do MediaMTX) deve ser o IP da rede local ou público que os clientes alcançam, não um endereço de pod ou
  de loopback. O Safari recusa candidatos de loopback.
- **UDP 8189 aberto** dos clientes até esse endereço; TCP 8189 é a alternativa para redes restritivas.
- Sem WebRTC funcionando, o player usa LL-HLS (alguns segundos de atraso) e continua tentando WebRTC em
  segundo plano.

## RTMP dos apps da DJI

O DJI Fly (drones de consumo, como a linha Mini) e o DJI Pilot 2 publicam RTMP. O DJI Fly envia o áudio
antes do cabeçalho de vídeo, o que o MediaMTX rejeita, então o RTMP vai para uma **entrada RTMP**
(nginx-rtmp + ffmpeg) que espera o vídeo e repassa ao MediaMTX por RTSP. A chave de stream é por aeronave,
estável, e validada pela API na publicação. Em uma máquina a entrada é o serviço `rtmp-ingest` (porta
1935). No Kubernetes o chart a roda no pod de cada gateway (`media.rtmpIngest.enabled`, ligado por padrão;
imagem `rtmp-ingest` do `docker-bake.hcl`), e a porta 1935 fica no LoadBalancer do gateway. O listener RTMP
do próprio MediaMTX está desligado, então os dois nunca disputam a porta.

## Compartilhar uma transmissão

Uma câmera pode ser compartilhada como link público com QR code (`/v/{token}`, revogável). O link usa o
endereço público da plataforma, então defina `PUBLIC_URL` antes de compartilhar fora da rede local.

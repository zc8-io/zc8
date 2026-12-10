---
title: Vídeo e telas
description: TVs (todas as transmissões dos agentes de TV), Quiosque (telas com o kiozc-agent) e Drones.
---

Dois agentes rodam fora do zc8 e se conectam a ele. Nenhum precisa de porta aberta no sentido do zc8.

| Agente | Roda em | Atende o app |
| --- | --- | --- |
| **zctv-agent** | Um gateway de vídeo, ao lado do MediaMTX (CFTV) | TVs |
| **kiozc-agent** | Cada player de tela: Pi, Linux, Mac, Windows | Quiosque |

Os dois são configurados pela plataforma.

## TVs

`/{org}/tvs`. Todas as transmissões que os agentes de TV da organização levam:
- **câmeras de segurança e canais de gravadores** (RTSP, lidos pelo agente mais próximo);
- **drones** (RTMP dos apps da DJI);
- **transmissores:** um encoder ou o OBS publicando por **RTMP** ou **SRT**.

Como funciona:
- **Visualização:**
  - **videowalls** (1, 2×2, 3×3, 4×4, foco) com páginas, rondas e tela cheia;
  - transmissões no mapa;
  - um **link de compartilhamento** por transmissão (uma transmissão ao vivo, por tempo limitado).
- **Reprodução:** o navegador toca primeiro por **WebRTC**, depois LL-HLS. Quando o fluxo principal falha, a transmissão usa o sub-fluxo da câmera.
- **SRT:** o botão **SRT** de uma transmissão SRT dá o link de publicação para um encoder (válido por um ano). Qualquer transmissão pode ser lida por SRT pelo OBS ou vMix com um link de 4 horas.
- **Adicionar uma câmera:** Novo dispositivo › câmera. O agente pode **descobrir** câmeras ONVIF na sua rede e **testar** uma URL RTSP antes de salvar.
- **Agentes:** ficam em **Administração › Agentes › Agentes de TV** (os compartilhados, no console da plataforma). Lá, por agente:
  - **Status e ressincronizar;**
  - **Logs:** do agente e do MediaMTX, senhas mascaradas;
  - **Atualizar:** para uma nova versão do zctv-agent, com checksum conferido;
  - **Reiniciar;**
  - **Configurações do MediaMTX:** só uma lista segura;
  - **Hosts públicos e o endereço SRT.**

  Veja [Agentes de TV](/docs/pt-br/engineering/media-gateways/).

## Quiosque

`/{org}/kiosk`. Telas de recepção e videowalls.

1. **Pareamento:** instale o **kiozc-agent** num player; ele mostra um código e um QR code. Lendo o QR (`/pair/{código}`) ou digitando o código em Quiosque › Players, o player entra na organização. O player informa seus monitores.
2. **Telas:** cada monitor vira uma tela. Uma tela mostra um **dashboard**, uma **playlist** ou uma **página de app**, como os painéis de recepção da Segurança.
3. **Dashboards:** widgets ao vivo sobre os dados da organização, desenhados para o tamanho da tela. Podem ser compartilhados com um link revogável (`/s/{token}`).
4. **Playlists:** dashboards e páginas de app, cada um mostrado por um tempo definido.
5. **Tomada de tela:** "Mostrar nas telas" coloca um endereço em todos os players (ou em um) até "Voltar ao normal". Sobrevive a reinícios do player.

A presença dos players (online/offline) alimenta o SRE e os alertas `agent_offline`. Abas: Players e
videowalls, Dashboards, Playlists.

## Drones

`/{org}/drones` (fase 1).

**Aeronaves enterprise** (DJI Matrice 4T primeiro) se conectam pela nuvem de terceiros do DJI Pilot 2:
1. O piloto abre a página `/dji` do zc8 no controle.
2. O piloto digita um código de 6 dígitos do app.
3. A aeronave aparece **ao vivo no mapa**, com telemetria.

| Aba | O que contém |
| --- | --- |
| **Ao vivo** | Aeronaves no mapa, com telemetria. |
| **Voos** | Trajetos e autorizações. |
| **Rotas** | Planejadas no zc8 (WPML), baixadas pelo Pilot 2. |

O **vídeo ao vivo** é enviado a um agente de TV por comando do zc8 e aparece no TVs. **Aeronaves de consumo**
(Mini 5 Pro com DJI Fly) enviam só vídeo ao vivo, por RTMP. Papéis: operadores planejam voos e registram
autorizações; gestores adicionam aeronaves, pareiam controles e editam rotas.

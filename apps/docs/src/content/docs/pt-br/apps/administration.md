---
title: Administração e operação
description: SRE, a Administração da organização (membros, times, apps, integrações e mais) e o console da plataforma.
---

## SRE

`/{org}/sre` (donos/admins). Uma página que diz o que está **no ar, fora, falhando ou esperando**, calculada a
partir do que o zc8 já registra:
- servidores de rede: sincronização da API, logins MQTT, se os uplinks chegam;
- gateways LoRaWAN;
- serviços de saída;
- agentes de TV;
- players do Quiosque;
- aeronaves;
- comandos pendentes;
- dispositivos que ficaram em silêncio.

Admins da plataforma também veem os serviços da plataforma (do Prometheus). Cada linha leva até onde se
resolve.

## A Administração da organização

`/{org}/admin`, para donos e admins.

| Aba | O que faz |
| --- | --- |
| **Membros** | Membros e convites. Um convite exige e-mail verificado. |
| **Times** | Times, seus membros (líder ou membro) e suas **concessões** sobre apps (papel + escopo). |
| **Apps** | Apps instalados (do plano) e configurações dos apps, como "aberto à organização inteira". |
| **Integrações** | Sistemas externos com que o zc8 conversa (abaixo). |
| **Agentes** | Nosso software nos hosts da organização: agentes de TV, players de quiosque, PCs de laboratório (abaixo). |
| **Sites** | Plano Enterprise: as instalações próprias do zc8 da organização e as plataformas pares (abaixo). |
| **Domínios** | O domínio próprio da organização (marca própria). |
| **Desenvolvedores** | Construa sobre os dados da organização (D90): **chaves publicáveis** para apps no navegador (só leitura, dispositivos e origens escolhidos), **chaves secretas** para servidores (escopos read, stream, commands, lake, video), o download do template de app (ou `pnpm create zc8-app`) e exemplos para copiar (curl, Python + DuckDB, OpenCV por RTSP, o SDK). |
| **Site público** | O texto e os links das páginas iniciais da organização e dos times. |
| **Login e chaves** | Senha ligada/desligada, SSO (OIDC/SAML), entrada automática por domínio de e-mail. |
| **Plano** | Plano, uso e limites; **pague pelo uso** (D91): dados lidos, downloads e minutos de vídeo do mês contra o plano, e quanto a organização permite gastar além dele (alertas em 80 % e 100 %). |

### Integrações

Os sistemas externos com que o zc8 conversa (D83). Cada grupo é independente, tem o seu próprio **Adicionar** e é
um item de acordeão que, fechado, ainda diz o que tem dentro (contagens, o que está online ou com erro). O estado
aberto/fechado fica guardado no seu navegador.

| Grupo | O que contém |
| --- | --- |
| **Servidores de rede** | **Conectar ChirpStack / Conectar ThingPark**, depois os **servidores LoRaWAN**, um item cada (nome, tipo, dispositivos, última sincronização ou erro). Aberto: sincronizar, testar (ThingPark), chave de API, eventos MQTT, login NATS MQTT do ThingPark, certificados do ChirpStack e o espelho. |
| **Armazenamento de dados** | Servidores **InfluxDB 3** (testar, bancos com classe, papel e retenção, o par `{classe}` + `audit_{classe}` num clique, excluir digitando o nome); **onde moram os dados** (classes × organização/times, D79); e os **serviços InfluxDB** que gravam e leem, cada um ligado a um servidor › banco. Um serviço de escrita tem o seu próprio **O que enviar**. |
| **Encaminhamento** | **Webhooks** (lotes JSON assinados) e **MQTT de saída**: configurar, ativo, trocar a identidade NATS, excluir, e **O que enviar**: a organização, um time, um grupo de dispositivos ou um dispositivo (também dados públicos de outras organizações), opcionalmente só alguns tipos de sensor. |
| **Exportações de dados** | Um arquivo **Parquet** diário com as leituras da organização no seu próprio bucket compatível com S3 (AWS S3, Google Cloud Storage, MinIO, Ceph): `{prefixo}/date=AAAA-MM-DD/readings.parquet`, para BigQuery, Snowflake, Databricks ou DuckDB (D91). Pausar, retomar, excluir; a chave secreta nunca é mostrada de novo. |
| **OpenProject** | **A conexão com o OpenProject** (URL + token de API). O zc8 espelha projetos e pacotes de trabalho a cada 5 minutos; tarefas são criadas no OpenProject, nunca no zc8. |

Não existem mais "perfis de integração" separados: cada serviço carrega o seu próprio *o que enviar*. Os tipos
de serviço que nunca rodaram (entradas MQTT/HTTP/gRPC, push gRPC, ClickHouse) saíram; uma entrada volta como grupo
próprio quando for construída, como os servidores de rede. Segredos são só de escrita em todo lugar: a página só diz se
um está definido. Como funcionam a escrita e a leitura do InfluxDB: [InfluxDB: armazenamento, escrita e leitura](/docs/pt-br/engineering/influxdb/).

### Agentes

Nosso software rodando nos hosts da organização (D83), numa lista com tipo, estado, versão e último contato:
**agentes de TV** (junto às câmeras, gerenciados aqui: URLs, versões, hosts públicos, configurações do MediaMTX,
logs, atualização, reinício), **players de quiosque** (pareados e gerenciados no app Quiosque) e **PCs de
laboratório** (Prédios Inteligentes). Um agente não é um dispositivo: um dispositivo produz dados sobre o mundo; um
agente trabalha para a plataforma e pode trazer dispositivos.

### Sites

No plano Enterprise (admins da plataforma sempre): instalações do zc8 que a organização roda nos próprios hosts (uma
VM ou um Pi), cada uma pelo seu agente do site `zc-agent` (D84). **Novo site** dá um código de uso único; o site se
cadastra com ele e guarda a própria chave. Por site:
- **estado:** online, último contato, versão, host, dados à espera de envio, contêineres, saúde;
- **atualizações:** aprove uma versão assinada; ela é aplicada na janela de manutenção do site, depois dos sites
  canário, e revertida pelo próprio site se ele não ficar saudável;
- **dispositivos e apps:** quais dispositivos e apps da organização o zc8 do próprio site tem;
- **comandos:** status, ressincronizar, logs, reiniciar um serviço, backup (ficam na fila enquanto o site está offline).

Uma **plataforma par** é outro zc8 que compartilha dados com esta organização (dados públicos, dispositivos
escolhidos ou tudo).

## Console da plataforma

`/admin`, para admins da plataforma:
- **Organizações:** todos os inquilinos, criar um e convidar o dono, mudar planos;
- **Pedidos:** pedidos de novas organizações (de `/start`);
- **Configurações:** todas as configurações da plataforma, como e-mail, NATS, vídeo e versões (D61). O ambiente guarda só a URL do banco e a chave de segredos.
- **Catálogo:** fabricantes, modelos de dispositivo e seus sensores;
- **Agentes de TV:** os compartilhados, usados por organizações que não têm os seus;
- **InfluxDB 3:** os servidores InfluxDB compartilhados, seus bancos e a qual organização cada banco está atribuído;
- **Sites:** todos os sites gerenciados e plataformas pares, os sites canário e as **versões** assinadas;
- **Saúde da plataforma:** verificações do Prometheus.

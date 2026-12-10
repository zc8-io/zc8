---
title: Como os apps funcionam
description: Organizações, times e apps no zc8 — quem abre o quê, e a lista de todos os apps como funcionam hoje.
---

As funções do zc8 são **apps**. Uma organização (um campus, uma empresa) tem **um** de cada app que usa,
sobre todos os seus dados: um Centro de Energia, um app TVs, um WebLab. Os times não recebem cópias de um
app; recebem **acesso** a ele. Esta página explica esse modelo e lista todos os apps. As páginas seguintes
descrevem cada app como funciona hoje, agrupados por área:

- [Dispositivos e dados](/docs/pt-br/apps/data/): Dispositivos, Mapa de sensores, Ao vivo, Alertas & Relatórios
- [Operação do campus](/docs/pt-br/apps/campus/): Energia & Água, Prédios Inteligentes, Manutenção, Inventário, Segurança, Recarga xEV
- [Vídeo e telas](/docs/pt-br/apps/video/): TVs, Quiosque, Drones
- [Laboratórios, veículos, manufatura e ensaios](/docs/pt-br/apps/labs/): WebLab, Telemetria veicular, Manufatura, Bancadas de Teste de Motores, Irrigação
- [Administração e operação](/docs/pt-br/apps/administration/): SRE, a Administração da organização, o console da plataforma

## Organização, time, app

| Conceito | O que é | Exemplo |
| --- | --- | --- |
| **Organização** | Um inquilino. É dona de dispositivos, ativos, apps e membros. | `imt` |
| **Time** | Um grupo de membros dentro de uma organização. | "Racing Team", "Manutenção" |
| **App** | Uma função que a organização instalou, sobre os dados da organização. | Centro de Energia |

- **Apps instalados** vêm do **plano** da organização: mudar o plano instala ou remove apps.
- **Quem abre um app:**
  - **Donos e admins** da organização abrem todos os apps instalados e podem fazer tudo neles.
  - Um **time** recebe uma **concessão** sobre um app (Administração › Times):
    - **Papéis:** visualizador, operador ou gestor.
    - **Escopos:** a organização inteira, os dispositivos do próprio time, alguns ativos, alguns grupos de dispositivos ou alguns itens do app (bancadas, áreas irrigadas, aeronaves).
    - Os membros do time abrem o app com o que a concessão permite. `?team=` no endereço abre a visão daquele time.
  - Alguns apps podem ser abertos por **todos os membros** da organização, sem time:
    - Prédios Inteligentes, quando instalado com o público "organização inteira" (alunos procurando software e reservando salas);
    - Recarga xEV (cada membro carrega o próprio veículo);
    - WebLab, quando um experimento está aberto à organização e ligado.
- **O que os papéis significam** depende do app. Por exemplo:
  - em Manutenção, visualizadores relatam problemas, operadores (técnicos) trabalham nas ordens de serviço e gestores fazem a triagem e encerram;
  - em Drones, operadores voam e gestores adicionam aeronaves.
- **Os dispositivos são da organização.** Todo usuário do app os vê, a menos que um dispositivo seja restrito ao seu time; aí só esse time e donos/admins o veem.

## Páginas públicas e privadas

| Página | Quem pode abrir |
| --- | --- |
| `/{org}` e `/{org}/{time}` | **Todos.** As páginas iniciais da organização e dos times (texto editado em Administração › Site público). |
| `/{org}/{app}` | **Membros conectados que podem usar aquele app.** Todo app é privado. |
| `/s/{token}` | **Quem tiver o link.** Um painel de quiosque compartilhado ou um painel de recepção da Segurança; revogável. |
| `/lab/{token}` | **Quem tiver o link.** Assistir a um experimento do WebLab ao vivo, sem controle; revogável. |
| Link de compartilhamento de uma transmissão do TVs | **Quem tiver o link.** Uma transmissão ao vivo, por tempo limitado. |

## Menus: áreas de trabalho

A barra lateral lista Início, **Apps** (o lançador: primeiro os apps que você pode abrir, depois os outros com
o motivo) e os times da organização.

- **Áreas de trabalho:** apps relacionados aparecem como uma entrada com abas no topo:
  - **Alertas & Relatórios:** Relatórios, Alertas;
  - **Prédios Inteligentes:** Prédios Inteligentes, Manutenção;
  - **Energia & Água:** Centro de Energia, Centro de Água;
  - **Telemetria veicular:** Telemetria, Análise de corrida.
- Cada aba continua sendo um app com seu próprio acesso: quem tem só Manutenção vê só essa aba.

## Todos os apps

| App | Endereço | Para que serve | Estado |
| --- | --- | --- | --- |
| Dispositivos | `/{org}/devices` | **Registro e provisionamento:** dispositivos, ativos, sensores, grupos, canais Modbus, consultas, espelho LoRaWAN, tarefas | Em uso |
| Mapa de sensores | `/{org}/maps` | Ativos e sensores no mapa do campus, com camadas (fluxos, chamados de manutenção, drones) | Em uso |
| Ao vivo | `/{org}/live` | Tudo que está chegando agora, com gráficos em tempo real que você fixa | Em uso |
| Alertas | `/{org}/alerts` | **Regras** sobre dados ao vivo ou armazenados; avisos por e-mail e na plataforma | Em uso |
| Relatórios | `/{org}/reports` | **Relatórios em PDF ou planilha**, baixados, enviados por e-mail ou agendados | Em uso |
| Centro de Energia | `/{org}/energy` | Consumo, demanda, qualidade de energia e custo dos medidores elétricos | Em uso |
| Centro de Água | `/{org}/water` | Consumo, nível dos reservatórios e hidrômetros | Em uso |
| Prédios Inteligentes | `/{org}/buildings` | Prédios, andares e salas nas plantas; reservas de salas; software dos PCs dos laboratórios | Em uso |
| Manutenção | `/{org}/facilities` | Relatar um problema; ordens de serviço até a solução | Em uso |
| Inventário | `/{org}/inventory` | O registro patrimonial: itens com seus números de patrimônio (código de barras, QR, RFID), onde estão, os dispositivos que são | Em uso |
| Segurança | `/{org}/safety` | Cruzes de ocorrências do trabalho e do público, relatórios mensais, painéis de recepção | Em uso |
| Recarga xEV | `/{org}/ev` | **Carregadores OCPP:** membros carregam; gestores cuidam de carregadores, preços e cartões RFID | Em uso (OCPP 1.6J e 2.0.1) |
| TVs | `/{org}/tvs` | Todas as transmissões dos agentes de TV: câmeras, gravadores, drones, transmissores RTMP/SRT | Em uso |
| Quiosque | `/{org}/kiosk` | Telas de recepção e videowalls com o kiozc-agent: dashboards, playlists, tomada de tela | Em uso |
| Drones | `/{org}/drones` | **Aeronaves DJI:** mapa e telemetria ao vivo, voos, autorizações, rotas, vídeo ao vivo | Fase 1 |
| WebLab | `/{org}/weblab` | Experimentos reais controlados à distância, uma pessoa por vez | Em uso, experimentos simulados marcados "Simulado" (veja [WebLab](/docs/pt-br/apps/labs/#weblab)) |
| Telemetria | `/{org}/telemetry` | A telemetria CAN de um veículo ao vivo | Em uso |
| Análise de corrida | `/{org}/race` | Voltas, canais e sobreposições de uma sessão registrada | Em uso |
| Manufatura | `/{org}/manufacturing` | Linhas de produção e montagem como blocos de ativos e seus dispositivos, ao vivo | Em uso |
| Bancadas de Teste de Motores | `/{org}/testbench` | Bancadas, motores e os dados de cada ensaio | Em uso |
| Irrigação | `/{org}/irrigation` | **Áreas irrigadas em escala:** solo ao vivo por profundidade, experimentos agronômicos | Em uso |
| SRE | `/{org}/sre` | O que está no ar, fora, falhando ou esperando | Donos/admins |

**Sem dados simulados (D64):** dados de demonstração não alimentam mais os apps reais. O simulador de dispositivo, o PC de demonstração da bancada e os simuladores locais de
carregador estão desligados; nada foi apagado. As linhas criadas pelos seeds `--demo` (prédio de
demonstração, itens do inventário, área de irrigação de exemplo, bancada de demonstração) continuam no banco.

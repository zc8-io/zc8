---
title: Laboratórios, veículos, manufatura e ensaios
description: WebLab, Telemetria veicular (Telemetria e Análise de corrida), Manufatura, Bancadas de Teste de Motores e Irrigação.
---

## WebLab

`/{org}/weblab`. Experimentos reais, chamados de **experimentos** (rigs), que as pessoas controlam à distância,
uma por vez, enquanto outras assistem ao vivo.

- **Tipos:** cada experimento é de um tipo definido no código, com seus parâmetros, limites, estado seguro e valores ao vivo:
  - uma malha de **controle de nível** com dois tanques (manual, liga/desliga, PID);
  - um **motor de passo;**
  - uma **câmara térmica.**
- **Driver:** um experimento roda num **ESP32** pelo NATS (driver `device`) ou no **simulador** interno (driver `sim`).
- **Fila de controle:** uma pessoa controla por vez, por um número definido de minutos. As outras esperam na fila.
  - Quando uma sessão termina, o experimento volta ao **estado seguro**.
  - Gestores podem conceder, reordenar, estender e revogar sessões.
- **Público:** cada experimento é aberto ao seu time ou à **organização inteira**. Abrir um à organização dá o WebLab a todos os membros, sem entrar em um time.
- **Assistir:** um experimento pode ter um **link de acompanhamento** público (`/lab/{token}`): ao vivo, só visualização, sem nomes.
- **Quem pode ligar ou desligar um experimento:** donos/admins da organização, os líderes do time do experimento e times com concessão de gestor.

**Simulado ou ao vivo.** Cada experimento roda em um de dois modos, escolhido nas configurações:
- **Simulado** (driver `sim`): o simulador interno faz o papel da planta. O experimento é sempre marcado
  **Simulado**: na lista, na página do experimento e no link público. Seus valores ficam na memória da API e
  nunca são gravados no InfluxDB.
- **Ao vivo** (driver `device`): o experimento mostra só os dados do seu ESP32, que chegam pelo NATS; o simulador não roda.

**Estado atual:** os três experimentos do IMT (Controle de nível, Motor de passo, Câmara térmica) rodam no
modo simulado e foram religados (D64, alterada em 04/12/2026). Eles foram desligados em 01/12/2026 pela D64;
enquanto estavam desligados, os membros não viam o WebLab, porque um experimento só abre o WebLab à organização
inteira enquanto está ligado. Um experimento passa para o modo ao vivo quando ganha seu ESP32. Veja
[Firmware do WebLab](/docs/pt-br/engineering/weblab-firmware/).

## Telemetria veicular

Uma área de trabalho com dois apps.

**Telemetria** (`/{org}/telemetry`): a telemetria CAN de um veículo ao vivo:
- escolha o dispositivo e as mensagens CAN;
- indicadores de enlace e conexão mostram se os dados estão chegando;
- os gráficos atualizam em tempo real.

**Análise de corrida** (`/{org}/race`): sessões a partir da telemetria CAN registrada, ou de um log importado
(CSV/TSV do i2 Pro, MoTeC, RaceStudio):
- gráficos sincronizados e o traçado GPS;
- voltas a partir de um marco de largada/chegada, tabela de voltas com a melhor e o Δ;
- sobreposição de voltas por distância e um traço de diferença de tempo contra uma volta de referência.

A análise roda no navegador.

## Manufatura

`/{org}/manufacturing` (era "Processo Industrial" até a D80): as linhas
de produção e montagem de um time como **blocos** ordenados de ativos (robôs, esteiras, estações), cada um com
os valores ao vivo dos seus dispositivos. Líderes editam as linhas do seu time. Sua classe de dados é
`manufacturing` (padrão 365 dias, escolhida por servidor InfluxDB).

## Bancadas de Teste de Motores

`/{org}/testbench`, uma entrada própria no menu desde a D80. Ensaiar motores é um serviço (bancadas, os motores
ensaiados nelas, ensaios), não um processo de produção, então não divide mais a entrada do menu com a
Manufatura. Sua classe de dados é `testbench` (90 dias, como os veículos).
- **Bancadas:** ativos fixos.
- **Motores:** ensaiados nelas.
- **Ensaios:** os dados de cada ensaio, lidos do InfluxDB onde seus dispositivos escrevem.
- O PC da bancada pode informar pelo agente da bancada; veja [Agente da bancada](/docs/pt-br/engineering/testbench-agent/).
- Os times recebem bancadas (escopo "itens"). Operadores registram ensaios; gestores cuidam das bancadas.

## Irrigação

`/{org}/irrigation`:
- **Áreas:** áreas irrigadas (um campo de futebol, uma parcela experimental), desenhadas em escala, em metros.
- **Elementos:** aspersores, válvulas, bombas, reservatórios, tubulações, setores, sondas de solo por profundidade, hidrômetros, pressão e clima.
- **Aba Ao vivo:** umidade do solo por profundidade e os outros valores ao vivo no desenho.
- **Aba Editar:** o desenho.
- **Aba Experimentos:** experimentos agronômicos feitos numa área, e o diário de campo.

Papéis: operadores escrevem o diário de campo; gestores editam desenhos e experimentos.

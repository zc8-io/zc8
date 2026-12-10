---
title: Dispositivos e dados
description: O app Dispositivos, o Mapa de sensores, Ao vivo, Alertas e Relatórios — como os dados entram e como as pessoas os leem.
---

## Dispositivos

`/{org}/devices` é o registro da organização. Todo o resto lê dele.

| Aba | O que contém |
| --- | --- |
| **Dispositivos** | Todos os dispositivos: modelo, número de série ou DevEUI, time, visibilidade, o ativo onde está montado, última atividade. **Novo dispositivo** pede fabricante e modelo; o modelo decide como ele se conecta (LoRaWAN, MQTT, HTTP, NATS, câmera, gravador, aeronave) e quais campos preencher. |
| **Ativos** | **A árvore de lugares e coisas:** campus › prédio › andar › sala, uma máquina, um campo. Ativos podem pertencer a um time; os líderes do time editam os ativos do time. |
| **Sensores** | **Uma linha por medida que um dispositivo envia** (`sensor_type`), com unidade e visibilidade. |
| **Canais Modbus** | **Registradores lidos por dispositivos Modbus:** endereço, tipo, escala. |
| **Grupos** | **Etiquetas sobre dispositivos, ativos ou sensores.** Perfis, alertas, relatórios e concessões podem usá-las. |
| **Consulta** | **Consultas de histórico livres** sobre qualquer seleção: gráfico, tabela, CSV, PDF. |
| **Provisionamento** | *Donos/admins.* Credenciais NATS por dispositivo (mostradas uma vez), ativar/desativar, mudar de time. |
| **LoRaWAN** | **O espelho de cada servidor de rede:** seus dispositivos, gateways, registro e comandos, em cada conexão ChirpStack ou ThingPark. |
| **Tarefas** | **Pacotes de trabalho do OpenProject** ligados a dispositivos e ativos, quando o OpenProject está conectado. |

**Como os dados chegam:**
1. O dispositivo publica por uma de suas conexões.
2. O zc8 **decodifica uma vez**, com o decodificador do modelo.
3. A leitura é guardada no InfluxDB e publicada ao vivo.

**Tipos** de dispositivo: dispositivo final, gateway, câmera, gravador (seus canais são dispositivos filhos) e
aeronave. **Comandos** para dispositivos LoRaWAN saem um downlink por uplink, e cada um é conferido pelo
uplink seguinte.

## Mapa de sensores

`/{org}/maps` mostra o campus num mapa de satélite: todo ativo com coordenadas e os valores mais recentes dos
seus dispositivos. Camadas:
- **sensores;**
- **fluxos de água e energia:** arestas dirigidas entre prédios, animadas pelo seu medidor (o antigo Mapa de fluxos);
- **chamados de Manutenção:** pinos vermelhos, amarelos e verdes;
- **aeronaves** do app Drones.

Gestores posicionam ativos e editam fluxos.

## Ao vivo

`/{org}/live` lista tudo que está chegando agora, por dispositivo, ativo ou sensor. Clique numa leitura para
fixar seu gráfico em tempo real no topo. Os gráficos são o mesmo grupo de gráficos de todos os outros apps:
zoom e arraste, cursor ligado e detalhe carregado no zoom.

## Alertas

`/{org}/alerts` (área Alertas & Relatórios). Uma **regra** observa as leituras de um dispositivo, opcionalmente
de um sensor:
- **regras ao vivo** conferem cada leitura nova;
- **regras de consulta** conferem a cada poucos minutos um agregado (média, mín., máx., soma, aumento, contagem, último) numa janela, contra um limite ou como variação % sobre a janela anterior.

Quando uma regra começa a **disparar**, abre um evento e avisa:
- por **e-mail** aos endereços da regra;
- **na plataforma:** donos, admins e o autor.

Um intervalo mínimo evita repetições. O modo `agent_offline` observa os agentes de campo (players do
Quiosque, agentes de TV, PCs de laboratório) em vez de um sensor.

O modo **problema em site** (donos e admins) observa os sites gerenciados (D84): offline, dados à espera de envio,
disco cheio, uma atualização que falhou ou atrás da versão mais recente.

Abas: Visão geral, Regras, Histórico.

## Relatórios

`/{org}/reports`. Relatórios em **PDF ou planilha**, gerados no servidor a partir de modelos, sobre qualquer
seleção de ativos, dispositivos e sensores:
- **extrato de energia:** kWh e custo, no formato de conta de luz;
- **extrato de água:** m³;
- **relatório de dados:** estatísticas, gráficos de tendência, leituras brutas opcionais;
- **relatório de alertas.**

Cada um pode ser baixado, enviado por e-mail ou **agendado** (diário, semanal, mensal, no horário local da
organização). O trabalho agendado roda em uma réplica da API por vez (o líder dos jobs em segundo plano).

## Análise de dados

`/{org}/analysis` (D89–D91): **SQL sobre todas as leituras que a organização guarda**, por anos, no data lake.

| Parte | O que faz |
| --- | --- |
| **Tabelas** | `readings` (toda leitura: dispositivo, tipo de sensor, horário, valor, time, ativo), `devices`, `installations` (onde cada dispositivo esteve, e quando), `assets`, `teams`, `device_models`, `sensor_types` (com as **unidades SI**). Clique numa coluna para inseri-la. Só os dados da própria organização aparecem. |
| **Consulta** | Um SELECT (SQL do DuckDB). **Executar** (Ctrl/⌘ + Enter) mostra até 10.000 linhas; **CSV** e **Parquet** baixam o resultado inteiro (até 5 milhões de linhas). **Exemplos** para começar: médias diárias, leituras por ativo, dispositivos em silêncio, mín/méd/máx por hora. |
| **Uso** | Os dados lidos e baixados no mês contra a franquia do plano (pague pelo uso, D91). |

O mesmo SQL funciona em scripts com uma chave secreta que tenha o escopo `lake` (`POST /api/v1/lake/sql`; Administração › Desenvolvedores tem exemplos).

**Canais Modbus:** um controlador Modbus (UC100, UC300) envia números de canal, não grandezas. As leituras dele só são guardadas para os canais configurados na aba **Canais Modbus** do dispositivo, cada uma como o tipo do seu sensor. As leituras de canais não configurados são descartadas e contadas.

---
title: Operação do campus
description: Energia & Água, Prédios Inteligentes, Manutenção, Inventário, Segurança e Recarga xEV como funcionam hoje.
---

## Energia & Água

Uma área de trabalho com dois apps.

**Centro de Energia** (`/{org}/energy`) lê os medidores elétricos: dispositivos que enviam um contador de kWh
(`energy_a_plus`) ou a potência ativa total.

| O que mostra | Como é calculado |
| --- | --- |
| **Consumo** | Por dia local, a partir dos aumentos do contador (zeragens ignoradas). |
| **Demanda** | Potência média a cada **15 minutos**, somada entre medidores (a janela de faturamento da concessionária); pico do mês. |
| **Por setor** | O local de nível mais alto de cada medidor. |
| **Qualidade de energia** | Últimas tensões, correntes, fator de potência e frequência. |
| **Custo** | kWh × tarifa, projetado até o fim do mês; 6 meses de histórico. |

**Centro de Água** (`/{org}/water`):
- **hidrômetros:** contadores de pulsos, convertidos em m³ com os litros por pulso de cada medidor;
- **reservatórios:** nível em %, volume e estado baixo/alto depois que a capacidade é definida;
- consumo diário contra o mês anterior, consumo por prédio, vazão da última hora, um painel de reservatórios com tendência de 24 h.

Como funcionam:
- **Carga rápida:** os dois centros carregam em partes:
  - a parte ao vivo;
  - os dias fechados, dos totais diários guardados no PostgreSQL e em cache no navegador;
  - os meses.
- **Aba Gráficos:** um gráfico por local ou ponto de medição.
- **Pontos de medição (D94):** um medidor é instalado num ponto ("Entrada de água – Bloco A"), então trocar o medidor mantém o histórico e os totais do ponto.
- **Times:** `?team=` mostra a fatia de um time.
- **Quem faz o quê:** operadores criam alertas e relatórios; gestores mudam as configurações (tarifa, litros por pulso).

## Prédios Inteligentes

`/{org}/buildings` (área Prédios Inteligentes, com Manutenção).

- **Locais (D93):** o Smart Buildings é onde a **árvore de locais** da organização é feita, e só aqui, pelos seus gestores: **campi**, **prédios**, **andares**, **salas**, **áreas comuns** e **áreas externas** (um campo de futebol, uma lavoura, um estacionamento). Inventário, Irrigação e os outros apps escolhem dessa árvore. Os sensores de uma sala, o medidor de um andar e o sensor de presença de um corredor são instalados ali (ou num ponto de medição dentro dele, mostrado com o nome do ponto), e os valores somam das salas para os andares e dos andares para os prédios.
- **Espaços (D94):** um espaço é um local que as pessoas usam -- uma sala, uma área comum ou uma área externa. Tem um uso (sala de aula, laboratório... campo esportivo, estacionamento, jardim, lavoura), uma capacidade e reservas: um campo de futebol é reservado como uma sala.
- **Contornos (D94):** campi, prédios e áreas externas podem ter o contorno desenhado no mapa de satélite (clicando nos cantos); o Mapa de sensores os desenha.
- **Aba Locais:** plantas (imagens enviadas) com cada sala desenhada, colorida pela métrica escolhida: temperatura, CO₂, umidade, ocupação, energia.
- **Aba Agenda:** reservas de salas e de espaços externos.
- **Aba Encontrar software:** quais PCs dos laboratórios têm um programa instalado e se estão em uso. Os PCs informam pelo `pc-agent` com um token `zpc1_`.
- **Quem abre:**
  - instalado para a **organização inteira** (alunos e funcionários, sem precisar de time);
  - **times gestores** (suas concessões) cuidam de locais, plantas, dispositivos, computadores e agenda, opcionalmente só de alguns prédios.

## Manutenção

`/{org}/facilities`:
1. **Qualquer pessoa relata** um problema com poucos campos: categoria, uma linha, onde (ponto no mapa, ativo ou texto), urgência, fotos.
2. A **equipe de manutenção faz a triagem:** categoria, prioridade com prazos de resposta e de solução, duplicados, recusa.
3. Ela despacha **ordens de serviço** para os técnicos: instruções, agendamento, pausas, encerramento.
4. Quem relatou **acompanha** o chamado até o fim.

Os chamados aparecem como pinos no Mapa de sensores. Abas: Chamados, Ordens de serviço, Configurações
(categorias, prazos). Papéis: visualizadores relatam, operadores são técnicos, gestores coordenam a equipe.

## Inventário

`/{org}/inventory` (era "Almoxarifado" até a D81). O **registro patrimonial**
da organização: um registro por unidade física que a organização possui, com seu **número de patrimônio**. Não
é um estoque de consumíveis (sem quantidades); um almoxarifado é só um dos seus locais.

- **Itens:**
  - **número de patrimônio:** vindo do sistema de patrimônio da própria organização (o número da etiqueta de código de barras, digitado ou lido, nunca inventado pelo zc8) ou da sequência do próprio zc8 (prefixo + número), escolhido em Configurações;
  - número de série do fabricante, EPC RFID;
  - situação: em estoque, em uso, instalado, manutenção, perdido, baixado;
  - quem está com ele e até quando;
  - o **dispositivo** ou **equipamento** que ele *é*, e onde ele está instalado.
- **Equipamentos e armazenamento (D93, D94):** a aba **Equipamentos** cadastra equipamentos -- algo que a organização possui e que não envia dados sozinho: um hidrômetro mecânico, um quadro elétrico, um reservatório, uma bomba, um veículo -- com seu item, onde fica (um local, um ponto de medição ou outro equipamento) e se ele se move (o local de um veículo vem do GPS do seu rastreador); **Mover** guarda por onde ele passou. A aba **Armazenamento** tem armários, prateleiras e caixas, cada um dentro de um local do Smart Buildings; o Inventário não cria campi, prédios nem salas.
- **Uma só entrada (D88):** um dispositivo é cadastrado uma vez, só a partir dos modelos do catálogo: em Dispositivos, ou aqui com **Receber dispositivo** (o mesmo formulário). O Inventário não cria dispositivos como itens comuns; o item de um dispositivo mostra fabricante, modelo, série e categoria vindos de Dispositivos, somente leitura. Dispositivos virtuais (calculados, sem hardware) não têm item.
- **Todo dispositivo também é um item aqui (D86):** cadastrar um dispositivo cria seu item. Com a numeração do zc8 ele recebe o próximo número. Com a numeração da própria organização ele aparece "a etiquetar" até a etiqueta ser lida. Um item recebido e etiquetado antes do cadastro do dispositivo passa a ser esse dispositivo quando o número dele é dado ao dispositivo (Dispositivos: editar o dispositivo, digitar ou ler o número).
- **Uma caixa, um registro (D94):** uma caixa que envia dados é um **dispositivo**; uma que não envia é um **equipamento**; cada um tem exatamente um **item**. Um hidrômetro LoRaWAN é só um dispositivo (o modelo do catálogo diz que é um hidrômetro); um contador de pulsos num hidrômetro mecânico é um dispositivo num equipamento. **Locais** (Smart Buildings) e **pontos de medição** (o que é medido, e onde) não são coisas que você possui: não têm item.
- **Histórico de instalação (D86):** *Instalar*, *Mover para cá* e *Retirar (volta ao estoque)* registram quando, quem e por quê, a partir do dispositivo (Dispositivos: editar), do seu item (Inventário: Instalar / Devolver) ou de onde mais um dispositivo é instalado. Um dispositivo mostra por onde passou; um local, ponto ou equipamento (Dispositivos › Locais e equipamentos › "Dispositivos ao longo do tempo") mostra o que o mediu e quando. Ao instalar um medidor, dá para criar o ponto de medição na hora. As leituras guardam onde foram feitas: mover um sensor não move seus dados antigos.
- **Uma só fonte para o "onde":** o item de um dispositivo está instalado onde o dispositivo está instalado. Mover o dispositivo move o item (situação *instalado* / *em estoque*). Excluir um dispositivo mantém seu item, desligado, de volta ao estoque.
- **Leitura:** um leitor de código de barras USB/Bluetooth (ele digita o número) ou a câmera do celular (QR, Code 128, Code 39, EAN-13, Data Matrix) encontra o item.
- **Armazenamento:** armários, prateleiras e caixas, cada um dentro de um local.
- **Histórico:** cada movimentação fica registrada.
- **Etiquetas do zc8:** QR codes abrem `/w/{id}`, o item, para quem pode vê-lo.
- **Times:** cada time mantém seus itens (`?team=`); líderes editam os do seu time.

## Segurança

`/{org}/safety`. A comissão de segurança (CIPA) e os números de segurança do campus:
- **Ocorrências do trabalho** e **ocorrências do público** (visitantes): a cruz mês a mês das ocorrências por gravidade, indicadores, categorias.
- **Relatórios mensais** por sistema.
- **Painéis de recepção** (`/{org}/safety/panel/work` e `/panel/public`, D76): painéis em tela cheia para as TVs da recepção. Na página do painel:
  - **Link público:** mostrado uma vez, revogável, abre em `/s/{token}`;
  - **Mostrar num quiosque:** coloca o painel numa playlist do Quiosque.
- **Privacidade:** nada na Segurança é público por si só. Um player de quiosque só pode ler os painéis que suas telas mostram.

## Recarga xEV

`/{org}/ev`. Os carregadores de veículos elétricos da organização, operados pelo servidor **OCPP** do próprio
zc8 (`services/input/ocpp`, OCPP 1.6J e 2.0.1):

| Aba | Quem | O quê |
| --- | --- | --- |
| **Carregar** | Todo membro | Inicia e para **a própria** recarga. |
| **Minhas recargas** | Todo membro | Energia e custo por sessão. |
| **Extrato** | Todo membro | O extrato mensal. |
| **Gerenciar** | Gestores | Carregadores (cada um com sua senha OCPP), preços, cartões RFID, o extrato de todos. |

**Recarga inteligente:** o zc8 pode limitar a corrente dos carregadores (limites de recarga). As leituras do
medidor viram leituras normais (provider `ocpp`).

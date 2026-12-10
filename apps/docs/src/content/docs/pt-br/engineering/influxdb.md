---
title: "InfluxDB: armazenamento, escrita e leitura"
description: Como o zc8 grava leituras no InfluxDB 3 e as lê de volta hoje, como isso se liga a Administração › Integrações, a integração InfluxDB 3 (construída) e o plano (D79) de uma instância por tipo de dado, com uma casa por organização, time e classe.
---

O zc8 guarda toda série temporal (leituras de sensores) no **InfluxDB 3**, e todo o resto no PostgreSQL. Esta
página tem três partes:

1. **Como está construído:** como as leituras são gravadas, como a API as lê de volta e onde cada configuração fica em Administração › Integrações.
2. **O que o InfluxDB 3 Core permite:** os limites que orientam o desenho.
3. **O plano (D79):** uma instância de InfluxDB por tipo de dado, onde ficam os dados de cada organização e time, e como cada leitura encontra seu banco, tanto na escrita quanto na leitura. O passo 1, a integração InfluxDB 3, está construído (3.2).

## 1. Como está construído

### Escrita

```
dispositivo ─▶ adaptador ─▶ JetStream INGEST ─▶ parser (decodifica uma vez) ─▶ JetStream DATA  data.{org}.{time}.{vis}.{dispositivo}
                                                                                 │
                       services/output/data-influxdb3 ◀──────────────────────────┘
                       um adaptador por linha de serviço output.influxdb3 ativa
                       (identidade NATS própria zs1_, consumidores próprios, cliente InfluxDB próprio)
                                │  para cada registro: alguma fonte de um perfil que passa por aqui casa?
                                ▼
                       host / banco / measurement daquele serviço
```

- **Uma mensagem decodificada** (`DecodedPayload`: org, time, dispositivo, visibilidade, flag de backfill, horário, registros) tem um registro por `sensor_type`.
- **Um serviço de saída** (`transport.services`, tipo `output.influxdb3`) tem sua linha de configuração (`service_output_influxdb3_config`):
  - host, porta, TLS, token (criptografado);
  - banco e measurement (padrão `sensor_data`);
  - lotes: tamanho do lote, intervalo de envio, tentativas, workers;
  - um `read_token` opcional.
- **O serviço recebe** a união das **fontes** de todos os **perfis de integração** ativos que passam por ele (D1). Uma fonte é:
  - a organização inteira, um time, um grupo de dispositivos ou um dispositivo;
  - opcionalmente limitada a alguns tipos de sensor;
  - possivelmente dados públicos de outra organização.

  O `packages/go-integration` compila essas fontes em regras e em um consumidor JetStream por organização de
  origem. O próprio servidor NATS confere o filtro de cada consumidor, então um serviço nunca lê dados
  privados de outro inquilino.
- **Cada registro é testado sozinho** (`Routes.Match(org, time, dispositivo, visibilidade, sensor_type)`). Um dispositivo pode alimentar vários serviços, até separado por tipo de sensor.
- **Todo ponto tem o mesmo formato:**
  - tags `sensor_type`, `device_model`, `device_id`, `org`, `team`, mais `provider`, `dev_eui`, `sensor_id` e `asset_id` quando existem;
  - exatamente um dos campos `value_float`, `value_int` ou `value_bool`.
- **Falhas:** um lote que falha recebe nak e é tentado de novo; nada é descartado.
- **Backfill** (envio de cartão SD) passa pelo mesmo caminho.

**Nada grava fora deste caminho** (a D85 apagou o gravador direto MQTT e o gravador CAN do ZC2X). A Análise de corrida e o papel CAN das bancadas ainda leem o banco `zc2x`, tabela `telemetry`, que fica sem gravador até a telemetria veicular passar para este pipeline.

### Leitura

Todo app lê o histórico dentro da API (nunca uma chamada HTTP para si mesma):

| Leitor | Usado por |
| --- | --- |
| `src/data/series.ts` (`querySeries`), `src/data/aggregates.ts` (`queryBuckets`) | Gráficos, Ao vivo, Dispositivos › Consulta, regras de consulta dos Alertas, Relatórios, Energia/Água, Prédios Inteligentes |
| `src/routes/timeseries.ts` | A API de séries temporais e as exportações (CSV, JSON, Parquet) |
| `src/routes/api-v1.ts` | Chaves de API da organização (`/api/v1`: último valor, histórico em intervalos) |
| `src/rollups/job.ts` | Totais diários no PostgreSQL `rollups.device_days` (D46): dias fechados nunca são relidos do InfluxDB |
| `src/routes/race.ts`, `src/testbench/series.ts` | Telemetria CAN (`zc2x.telemetry`, banco vindo de `RACE_INFLUX_DATABASE`) |

A API decide **onde** ler em `src/transport/influx-read.ts`:

1. **Roteamento de leitura (D38).** Se um serviço `output.influxdb3` ativo com **token de leitura** recebe o dispositivo por uma fonte de perfil, o dispositivo é lido ali. Quando vários casam, ganha a fonte mais específica (dispositivo › grupo › time › organização), depois o serviço mais antigo.
2. **Senão**, o serviço **`input.influxdb3`** ativo mais antigo da organização.
3. **Senão**, o padrão da instalação (`infra.json`, ou `INFLUXDB_HOST`/`INFLUXDB_TOKEN` numa instalação de uma máquina).

Toda consulta num banco compartilhado recebe à força `"org" = <org>`, exceto para a organização dos dados
legados, cujo histórico é anterior à tag.

### Onde fica em Administração › Integrações

| Grupo | O que se define ali |
| --- | --- |
| **InfluxDB 3** | Os próprios servidores InfluxDB 3: testar, listar, criar e excluir bancos (3.2). |
| **Novo serviço** | Criar um serviço `output.influxdb3` (escrita) ou `input.influxdb3` (a leitura padrão da organização). |
| **Serviços** | A configuração de cada serviço (host, banco, measurement, token, token de leitura, lotes), ativo ligado/desligado e troca da identidade NATS. |
| **Perfis de integração** | Quais dados vão para quais serviços: as fontes, com tipos de sensor opcionais, e os serviços ligados. |

### Lacunas do que está construído

1. **A leitura pode discordar da escrita.**
   - O roteamento de leitura funciona por *dispositivo*, mas a escrita funciona por *registro*. Um dispositivo dividido entre dois bancos por tipo de sensor é lido de só um deles.
   - As leituras sempre usam a tabela `sensor_data`, mesmo quando o serviço grava outro measurement.
2. **"Onde está o histórico deste dispositivo?" é deduzido, não declarado.** Depende de quais perfis existem, de quais serviços têm token de leitura e da idade deles. Criar um perfil só de webhook não muda nada, mas criar um segundo serviço InfluxDB com token de leitura muda, sem aviso, de onde um dispositivo é lido.
3. **Não existe a noção de tipo de dado.** Um sensor de temperatura do campus e um canal de motor a 100 Hz seguem as mesmas regras. Retenção e host não acompanham o tipo de dado, a menos que cada dispositivo seja listado à mão.
4. **Mudar os dados de lugar quebra o histórico.** Se os dispositivos de um time vão para outro InfluxDB, a leitura muda na hora e o histórico antigo some dos apps.
5. **O zc8 não conhecia as instâncias de InfluxDB.** *Resolvido pelos passos 1 e 3:* os servidores são cadastrados, seus bancos criados com a retenção certa, e os serviços se ligam a eles em vez de repetir host e token.
6. **A telemetria CAN é um mundo à parte:** um banco fixo lido de uma variável de ambiente, fora dos perfis e do roteamento de leitura.

## 2. O que o InfluxDB 3 Core permite

O zc8 fixa o InfluxDB 3 Core (veja [Versões](/docs/pt-br/reference/versions/)). Conferido na 3.10.3:

| Limite (Core) | Valor | Consequência |
| --- | --- | --- |
| **Bancos por instância** | 5 (o `_internal` embutido não conta; um banco excluído deixa de contar na hora) | Os bancos são gastos com **tipos de dado e sua retenção**, não com inquilinos. |
| **Tabelas, todos os bancos** | 2.000 | Um measurement por tipo de dado (`sensor_data`), nunca um por dispositivo ou sensor. |
| **Colunas por tabela** | 500 | Conjunto fixo de tags, valores em três campos tipados. Sem problema. |
| **Retenção** | Por **banco**, definida só na criação (o Core não tem comando para mudar); dados vencidos são apagados a cada 30 min | Retenção diferente significa outro banco. |
| **Excluir um banco** | Exclusão suave; o servidor elimina após 72 h; o nome pode ser reusado na hora | O zc8 pede que o nome seja digitado e recusa enquanto um serviço ativo grava ali. |
| **Tokens** | Só tokens de administrador | Quem tem um controla todos os bancos daquela instância. |

Com o Core, o isolamento de uma organização numa instância **compartilhada** é a tag e o filtro `org` do zc8. Uma
organização que precisa ter as próprias credenciais (uma montadora, por exemplo) recebe uma **instância própria**.

## 3. O plano (D79)

A ideia é separar duas perguntas que os perfis hoje respondem juntas:

- **Casa: onde estes dados moram?** Uma única resposta por organização, time e tipo de dado. Os dados são gravados ali e lidos dali.
- **Cópias: quem mais recebe?** Os perfis continuam fazendo isso: webhooks, MQTT, o InfluxDB de um parceiro, um arquivo.

### 3.1 Tipos de dado (classes de dados)

Uma **classe de dados** é o **tipo de dado** a que uma leitura pertence: decide para qual instância e quais
bancos do InfluxDB a leitura vai, e portanto sua retenção. Os clientes diferem pela carga (alguns têm muitas
bancadas de motores, outros veículos, carregadores ou só IoT), então cada classe ganha **sua própria instância
de InfluxDB por padrão**, com dois bancos: **principal** (leituras decodificadas) e **auditoria** (quadros brutos).

| Classe | Dados típicos | Taxa | Principal | Auditoria | Arquivo (depois) |
| --- | --- | --- | --- | --- | --- |
| `iot` | **Sensores do campus:** medidores, conforto, água, solo | Minutos | `iot`, 365 dias | `audit_iot`, 90 dias | – |
| `ev` | **Leituras de medidor dos carregadores xEV** (sessões e cobrança ficam no PostgreSQL) | 30–60 s | `ev`, 365 dias | `audit_ev`, 90 dias | – |
| `vehicle` | **Telemetria CAN** de veículos de competição e pesquisa | 10–1000 Hz | `vehicle`, 90 dias | `audit_vehicle`, 90 dias | `archive_vehicle`, reduzido |
| `testbench` | **Canais de bancada de motores** (volume parecido com o dos veículos) | 1–100 Hz | `testbench`, 90 dias | `audit_testbench`, 90 dias | `archive_testbench`, reduzido |
| `manufacturing` | **Linhas de produção e montagem:** estações, tempos de ciclo, torque, contagens | ~1 Hz por estação | `manufacturing`, 365 dias (padrão; escolhida por servidor) | `audit_manufacturing`, 90 dias | por turno ou dia (depois) |
| `weblab` | **ESP32 dos experimentos do WebLab**; a instância pode rodar num dispositivo de borda | 1–10 Hz | `weblab`, 90 dias | `audit_weblab`, 90 dias | – |

Esses são **padrões**, num só lugar (`DATA_CLASSES` em `@zc8/types`): a retenção pertence de fato a cada banco, e o formulário que cria os bancos de uma classe num servidor deixa mudá-la para aquele servidor. Classes próprias por organização podem vir depois. Principal + auditoria usa 2 dos 5
bancos do Core, sobrando espaço para um arquivo e para mudanças.

- **Várias classes podem dividir uma instância** em instalações pequenas: `iot` + `audit_iot` + `ev` + `audit_ev` cabem numa instância Core. Por isso o modelo liga uma classe a uma instância + bancos; nunca supõe classe = instância.
- **Uma classe pode ter várias instâncias.** Quando a instância de bancadas encher, crie `testbench-2` e mude algumas organizações para lá (rotas, 3.3). Uma montadora que precise de isolamento total ganha **sua própria instância no seu próprio host** (uma instância da organização, abaixo).
- **Ensaios que valem guardar** (um ensaio de bancada, uma sessão de corrida) poderão ser exportados em resolução total como Parquet para o armazenamento de objetos ("Guardar este ensaio"), já que o banco bruto guarda 90 dias.

**Como um registro recebe sua classe.** O parser decide uma vez, a partir do registro que ele já carrega, e
marca a classe em cada registro (`SensorRecord.data_class`). Nada depois recalcula. A primeira regra que se
aplica vence:

1. **A exceção do dispositivo:** um EM300 preso num experimento vira `testbench`.
2. **A exceção do modelo para um tipo de sensor**, para um modelo que mistura tipos: a temperatura ambiente do PC da bancada continua `iot`, seus canais de 100 Hz são `testbench`.
3. **A classe do modelo** no catálogo: o modelo da OBU é `vehicle`, o PC da bancada é `testbench`, o EM300 é `iot`.
4. **`iot`.**

Todo modelo novo é classificado uma vez, no catálogo, por quem o cadastra. Os dispositivos herdam a classe.

### 3.2 Instâncias InfluxDB 3 (passo 1: construído)

**Integrações › InfluxDB 3** (organizações) e **Plataforma › InfluxDB 3** (admins da plataforma) cadastram
servidores InfluxDB 3 Core por nome, endereço e token de administrador. O endereço é qualquer host que a API
alcance: outra VM, um serviço do Kubernetes ou esta máquina (no Docker Compose, `http://influxdb3-core:8181`). O
zc8 confere endereço e token antes de salvar (`/ping` + a lista de bancos). O token fica criptografado e nunca é
devolvido.

| Quem | Instâncias | O que pode fazer |
| --- | --- | --- |
| **Admins da plataforma** | Instâncias da plataforma (compartilhadas) | **Tudo:** criar, excluir, definir classe e papel e atribuir um banco a uma organização. Também veem as instâncias próprias das organizações, só para leitura. |
| **Donos/admins da organização** | As instâncias próprias da organização | **Tudo** nelas. |
| | Instâncias da plataforma | **Só leitura:** apenas os bancos atribuídos à organização, nunca o endereço nem o token. |

O que o zc8 faz numa instância:
- **Testa a conexão** e registra quando conferiu e o resultado. O SRE mostra os servidores inacessíveis de uma organização.
- **Lista os bancos** com retenção, tabelas, classe, papel e organização atribuída.
- **Cria o par de bancos de uma classe** num clique: `{classe}` + `audit_{classe}` com a retenção da classe. Pode ser repetido; um banco que já existe fica como está.
- **Cria qualquer outro banco**, com sua retenção (`90d`, `12h`, `2w`, ou vazio para guardar para sempre).
- **Exclui um banco:** o nome precisa ser digitado. O zc8 recusa enquanto um serviço InfluxDB ativo (Integrações › Serviços) grava ou lê nele.
- **"Permitir que o zc8 crie e exclua bancos"** pode ser desligado por instância. Aí o zc8 só lista: use isso para um servidor que o zc8 nunca deve alterar, como o de produção.

Onde está construído:
- **API:** `apps/api/src/routes/influx.ts` e o cliente `src/influx/client.ts`.
- **Tabelas:** `transport.influx_instances` e `transport.influx_databases`. As duas são só do dono: o papel de inquilino não lê os tokens.
- **Web:** `apps/web/src/features/admin/InfluxAdmin.tsx`.
- **Sabores:** por enquanto só o Core. O modelo tem um campo `flavor` para que o InfluxDB 3 Enterprise e a Cloud entrem depois; eles trazem tokens por banco e retenção alterável, e os de nuvem precisam de Flight SQL para leitura.

### 3.3 Destinos e rotas de armazenamento

- **Um destino de armazenamento** é um serviço `output.influxdb3` como hoje, agora apontando para uma instância mais um banco. Sua retenção fica registrada, e é criada pelo zc8 quando a instância é da plataforma.
- **Uma rota de armazenamento** é uma tabela nova, `transport.storage_routes`:

  ```
  (organization_id, team_id | null, data_class, service_id, valid_from, created_by)
  ```

  - Exatamente uma rota **atual** por (organização, time, classe). A resolução vai time › organização › o destino padrão da plataforma para aquela classe.
  - **Uma rota é a casa:** o adaptador do destino grava aqueles dados, e a API os lê dali.
  - **Rotas nunca são editadas no lugar.** Mudar os dados de lugar significa uma linha nova com um novo `valid_from`.
- **Os perfis continuam** para as cópias. Um perfil ainda pode mandar os dados `vehicle` de um time para o InfluxDB de um parceiro ou para um webhook; isso nunca muda de onde o zc8 lê.
- **A heurística do `read_token` da D38 se aposenta:** a casa é declarada, não deduzida. O próprio token do serviço é usado para ler.

### 3.4 Escrita com rotas

Cada adaptador `data-influxdb3` recebe dois tipos de regra:
- **regras de casa:** as rotas de armazenamento que apontam para o seu serviço;
- **regras de cópia:** as fontes dos perfis, como hoje.

Um registro é gravado quando qualquer uma das duas casa. As regras de casa casam (org, time do dispositivo,
classe) no registro, primeiro as exceções de time.

A identidade NATS e os consumidores JetStream do adaptador são calculados a partir dos dois tipos, então a
fronteira entre inquilinos continua no servidor NATS. Uma rota só pode apontar para um serviço da mesma
organização, ou para um destino da plataforma oferecido a ela. Os assuntos DATA não mudam.

### 3.5 Leitura com rotas

O `influx-read.ts` ganha um único resolvedor: `homeOf(org, time, classe, de, até)`.
- Ele devolve um ou mais pares (destino, janela de tempo). Há mais de um quando uma rota mudou dentro da janela.
- Cada leitor agrupa suas séries (dispositivo, sensor_type) por casa, consulta cada casa só na sua janela e junta os resultados.
- Toda consulta num banco compartilhado mantém o filtro `org` forçado.

| Lacuna | O que a resolve |
| --- | --- |
| **1** | A classe é por registro, então o mesmo registro vai para o mesmo lugar na escrita e na leitura. O measurement vem do destino. |
| **2** | A casa é explícita. |
| **4** | A divisão em janelas mantém o histórico antigo legível depois de uma mudança. |
| **6** | A Análise de corrida e o papel CAN das bancadas leem a classe `vehicle` pelo mesmo resolvedor. O `RACE_INFLUX_DATABASE` se aposenta quando o gravador CAN entrar no pipeline. |

Períodos longos continuam usando totais:
- Os totais diários no PostgreSQL (D46) cobrem os dias fechados de todas as classes. Um banco `vehicle` que expira o dado bruto em 90 dias ainda tem seus resumos diários.
- Agregação por hora num banco de retenção longa (o processing engine do InfluxDB 3, ou um job da API) é um passo posterior, só para as classes que precisarem.

### 3.6 Administração › Integrações: "Armazenamento de dados"

Um grupo novo no acordeão, **Armazenamento de dados**, entre Servidores de rede e Agentes de TV:
- **Uma matriz:** uma linha por classe de dados; as colunas são **Organização** e depois cada time com exceção.
- **Cada célula** mostra o destino (instância › banco), sua retenção e sua saúde.
- **Trocar destino** pede o novo destino e quando começa (agora, por padrão). Grava uma linha de rota nova e diz o que acontece com os dados antigos: continuam legíveis lá até a retenção acabar; copiá-los é uma ação separada e explícita.
- **Por time:** "Usar o da organização" remove a exceção de um time.

Quem muda rotas: donos/admins da organização para a organização, e líderes de time para a exceção do próprio
time se a organização permitir (como nos grupos, D58).

O grupo **Serviços** continua com as linhas de serviço. Os **Perfis de integração** continuam com as cópias.

### 3.7 Exemplo de distribuição

| Instância | Bancos (retenção) | Usada por |
| --- | --- | --- |
| **iot** (plataforma) | `iot` (365 d), `audit_iot` (90 d), `ev` (365 d), `audit_ev` (90 d) | IMT e FSAE Live `iot` e `ev` (compartilhado, tag `org`); uma instalação pequena pode empilhar as duas classes assim |
| **vehicle** (plataforma) | `vehicle` (90 d), `audit_vehicle` (90 d), `archive_vehicle` | IMT › Racing Team `vehicle` |
| **testbench** (plataforma) | `testbench` (90 d), `audit_testbench` (90 d), `archive_testbench` | IMT › DMV `testbench` |
| **testbench numa montadora** (host próprio) | `testbench`, `audit_testbench` | A organização da montadora: isolamento total |
| **manufacturing** (host próprio da fábrica) | `manufacturing` (escolha da fábrica), `audit_manufacturing` (90 d) | As linhas de uma fabricante |
| **weblab** (dispositivo de borda) | `weblab` (90 d), `audit_weblab` (90 d) | WebLab do IMT |

Um time novo de laboratório herda `iot` e não precisa de nada. Quando o Racing Team precisar de um servidor
maior, ganha uma rota nova para uma instância `vehicle-2` a partir de amanhã. Os gráficos continuam mostrando as
voltas antigas da primeira instância até expirarem, e as novas vêm da `vehicle-2`.

**Regra prática de capacidade:** uma classe por instância por padrão (2–3 dos seus 5 bancos). Crie uma instância
quando a taxa de escrita, o disco ou o isolamento de um cliente pedirem.

### 3.8 Implantação

1. **A integração InfluxDB 3** (3.2): instâncias e bancos, nos níveis plataforma e organização. *Construída em 04/12/2026; testada só no `influxdb3-core:8181` local.*
2. **Classes no catálogo:**
   - `data_class` nos modelos de dispositivo, nos tipos de sensor por modelo e nos dispositivos;
   - o parser marca `SensorRecord.data_class`;
   - os modelos existentes são classificados (OBU → `vehicle`, PC da bancada → `testbench`, carregadores → `ev`, ESP32 do WebLab → `weblab`, estações de linha → `manufacturing`, o resto `iot`).
   - Nada roteia por ela ainda.
   *Construído em 04/12/2026:* `data_class` em `public.device_models`, `device_model_sensors` e `devices` (registry/0019); Plataforma › Catálogo define a classe de um modelo e a exceção de um tipo de sensor, Dispositivos › Provisionamento a de um dispositivo; `pgdir.DeviceProfile.ClassOf` decide, o parser marca `SensorRecord.data_class` em todo registro (também no KV `LAST`). Classificados até agora: carregadores ABB → `ev`, modelos ESP32 do WebLab → `weblab`, Beckhoff TwinCAT (PC da bancada) → `testbench`; o resto `iot`.
3. **Os serviços de saída escolhem "instância › banco"** em vez de redigitar host e token. *Construído em 04/12/2026:* os serviços InfluxDB de entrada e saída têm um `instance_id` opcional (transport/0004); o formulário oferece "servidor InfluxDB › banco" (ou um endereço digitado, como antes). A API copia o endereço e o token criptografado do servidor para as colunas do próprio serviço, então os adaptadores Go não mudam; mudar o endereço ou o token de um servidor atualiza todos os serviços ligados e reinicia seus adaptadores; um servidor com serviços ligados não pode ser removido. Uma organização liga seus próprios servidores, ou um banco da plataforma atribuído a ela, nunca outro banco de um servidor compartilhado (`src/influx/link.ts`).
4. **Rotas de armazenamento em sombra:** rotas iguais ao comportamento de hoje (o serviço padrão atual de cada organização como casa `iot`). Os leitores registram qualquer divergência entre `homeOf` e o resolvedor atual. *Construído em 04/12/2026:* `transport.storage_routes` (transport/0005; só acrescenta; `service_id` nulo = o padrão da instalação, só leitura: o serviço de entrada da organização, senão infra.json / `INFLUXDB_HOST`), `src/influx/homes.ts` (`homeOf` divide um período em cada mudança, rotas de time vencem a partir da própria data), `/api/orgs/:org/storage` (admins da organização: tudo, podem usar datas passadas; líderes de time: o próprio time daqui para frente, a menos que a organização desligue), **Integrações › Armazenamento de dados** (classes × organização/times, Mudar, histórico). `scripts/seed-storage-routes.ts` criou a base (toda classe de toda organização = padrão da instalação, desde 1970). Sombra: toda consulta do roteamento de leitura também pergunta às rotas e conta `zc8_storage_shadow_total{outcome=match|mismatch|unrouted}`, registrando `[storage-shadow]` uma vez por hora por dispositivo e diferença. Os líderes de time têm a API, mas ainda não uma tela (Integrações é para admins).
5. **As leituras passam para `homeOf`**, com divisão em janelas. O roteamento por `read_token` se aposenta.
6. **Escrita:** os adaptadores recebem as regras de casa. Perfis que só expressavam uma casa são removidos, e as cópias ficam.
7. **O gravador de auditoria** (quadros brutos do INGEST para `audit_{classe}`), o **redutor do arquivo** e o **"Guardar este ensaio"**.
8. **A matriz Armazenamento de dados** em Integrações.
9. **A telemetria CAN entra** na classe `vehicle`: execução em paralelo do gravador CAN no estilo da D5, depois o `RACE_INFLUX_DATABASE` se aposenta.

Cada passo pode ir para produção sozinho e pode ser desfeito, porque o resolvedor antigo fica até o passo 5
rodar sem divergências. O InfluxDB de produção nunca é alterado por esses testes; se for cadastrado no zc8, é com
"Permitir que o zc8 crie e exclua bancos" desligado.

### 3.9 Decidido, e ainda em aberto

Decidido (04/12/2026):
- **Classes:** `iot`, `ev`, `vehicle`, `testbench`, `manufacturing` e `weblab`, uma instância cada por padrão, cada uma com um banco principal e um `audit_`. Bancadas de teste de motores (um serviço de ensaio) e linhas de manufatura (produção) são apps e classes separados (D80).
- **Retenção padrão:** `iot`, `ev` e `manufacturing` 365 dias; `vehicle`, `testbench` e `weblab` 90 dias; todo banco de auditoria 90 dias. Cada servidor pode escolher a sua ao criar os bancos.
- **Líderes de time** podem apontar os dados do próprio time para outro servidor (os admins da organização podem travar isso).
- **O agente** num host de InfluxDB se chama `influxzc-agent`.
- **Quem gerencia:** instâncias da plataforma só pelos admins da plataforma; as instâncias próprias de uma organização pelos seus donos/admins.
- **Sabores:** só o InfluxDB 3 Core por enquanto, mantendo Enterprise e Cloud possíveis.

Ainda em aberto:
1. **Mudar dados de lugar:** quando uma rota muda, o zc8 deve oferecer copiar os dados antigos para a casa nova, ou só continuar lendo onde estão?
2. **Arquivo:** proposto como arquivos Parquet no armazenamento de objetos, gerados por ensaio e por sessão de corrida (resolução total) e toda noite antes de os dados expirarem, baixados em Relatórios › Arquivos, guardados 2 anos por padrão. A confirmar.

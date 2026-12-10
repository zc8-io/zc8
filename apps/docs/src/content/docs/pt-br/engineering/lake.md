---
title: "Data lake"
description: "Todas as leituras guardadas a longo prazo em Apache Iceberg (D89): o gravador, as tabelas, a retenção, a camada de consulta, as exportações e como operar."
---

O lake guarda todas as leituras por anos, num formato aberto que outras ferramentas leem diretamente (D89).
O InfluxDB guarda só a janela bruta recente, que atende painéis, alertas e gráficos recentes (D95: 7 dias, as leituras passam para o lake depois de `lake.influxDays` = 3; o padrão no código continua 90 até o backfill de cada instalação ser conferido).

| Peça | O que é | Onde |
| --- | --- | --- |
| **Formato** | Tabelas Apache Iceberg. Os arquivos são Parquet comuns (zstd), divididos por org, classe de retenção e dia. | pasta `warehouse/` do bucket |
| **Catálogo** | **Lakekeeper**, um catálogo REST Iceberg. Registra a versão atual de cada tabela e tem o próprio Postgres pequeno. | `lakekeeper:8181` (só dentro do cluster) |
| **Arquivos** | Um bucket S3: Garage localmente e em uma máquina, Rook-Ceph RGW no Kubernetes, depois VMs Garage dedicadas. **Nunca na VM do InfluxDB.** O bucket faz parte do backup externo. | bucket `lake` |
| **Gravador** | `services/output/lake` (Go, iceberg-go). **Roda exatamente um.** | `lake` |
| **Leitores** | A API, via DuckDB, e qualquer motor que fale Iceberg: DuckDB, Spark, Trino, Snowflake, BigQuery. | |

## Tabelas (namespace `zc8`)

| Tabela | Conteúdo |
| --- | --- |
| `readings` | Uma linha por leitura. Colunas: `org`, `team`, `device_id`, `sensor_type`, `retention_class`, `data_class`, `device_model`, `provider`, `dev_eui`, `asset_id`, `sensor_id`, `time` (UTC, µs), `value_float` / `value_int` / `value_bool`, `event_id`. Particionada por `org`, `retention_class`, `day(time)`. |
| `devices`, `device_models`, `sensor_types`, `assets`, `installations`, `teams`, `organizations` | **Contexto**, exportado do Postgres a cada hora. Uma tabela só é sobrescrita quando o conteúdo mudou. Os tipos de sensor levam sua unidade SI (D86). Só colunas descritivas são exportadas: nada de metadata, credenciais ou tokens. |

**Os ids são UUIDs canônicos (com hífens)**, então as leituras cruzam com o Postgres e com as tabelas de contexto.

**Classe de retenção:**
- `personal` quando o tipo de sensor descreve pessoas. Isso cobre presença, ocupação, contagem de pessoas, o radar de leito e localização (`Personal` em `packages/go-parse/record/units.go`).
- Senão, é a classe de dados (D79), com `iot` como padrão.

## O gravador

O gravador é um consumidor durável `out-lake` sobre todo o `DATA`, com o usuário NATS `outputs`.
- **Lotes:** as leituras ficam em buffer e são gravadas como um snapshot Iceberg a cada `LAKE_FLUSH_EVERY` (10 min) ou `LAKE_FLUSH_ROWS` (200.000), e então confirmadas.
- **Sem duplicatas:** a sequência no stream da última mensagem gravada fica salva na tabela (`zc8.data-seq`) **no mesmo commit**. Por isso, mensagens reentregues após uma queda entre o commit e a confirmação são puladas.
- **Um só gravador:** um advisory lock do Postgres faz uma segunda cópia esperar em vez de consumir. Dois gravadores pulariam, cada um, o que o outro buscou e ainda não gravou. O Helm o roda com `replicas: 1, strategy: Recreate`.

**Trabalho em segundo plano:**
- **Exportação do contexto:** a cada hora.
- **Manutenção:** diária, nesta ordem:
  1. apaga linhas com `sensor_type` vazio;
  2. aplica a retenção;
  3. apaga os dados de orgs que saíram;
  4. compacta em arquivos de cerca de 128 MiB;
  5. expira snapshots (com mais de 7 dias, mantendo os 10 últimos).
- **Exportações de dados:** a cada hora (abaixo).

**Métricas:** `zc8_lake_rows_written_total`, `zc8_lake_commits_total`, `zc8_lake_commit_errors_total`, `zc8_lake_commit_seconds`, `zc8_lake_exports_total`, `zc8_lake_export_bytes_total`.

## Retenção (D89)

Estes são os prazos das **leituras brutas** por classe de retenção. São máximos da plataforma; uma org pode definir prazos menores.

| Classe | Leituras brutas | Depois |
| --- | --- | --- |
| `iot`, `ev`, `manufacturing` (ambiente, energia, água, produção) | 5 anos | resumos diários no Postgres |
| `vehicle`, `testbench`, `weblab` | 2 anos | resumos |
| `personal` | 1 ano | resumos sem ligação com pessoas |

**Configurações:**
- **Plataforma:** `lake.retentionDays` substitui os padrões, ex.: `{"personal":365}`.
- **Org:** `lake.retentionDays` só vale onde for menor que o da plataforma.
- **Retenção legal:** `lake.legalHolds` (plataforma) é uma lista JSON de `{"org": "<uuid>"|null, "class": "<classe>"|null, "note": "…"}`. Nada que uma retenção cubra é apagado.

Os cortes caem em limites de dia, então a retenção remove arquivos de partição inteiros.

**Quando uma org sai (não existe mais):**
- o dia em que ela faltou pela primeira vez fica na tabela (`zc8.gone.{org}`);
- depois de **30 dias**, todos os seus dados no lake são apagados;
- os dados no InfluxDB expiram com a janela de 90 dias;
- os backups expiram no seu ciclo.

## Lendo o lake

### A API (`apps/api/src/lake/`)

A API roda um DuckDB no próprio processo, com `iceberg` e `httpfs`. As extensões são instaladas na imagem durante o build, então os pods não precisam de internet. A memória é limitada a 1 GB e as threads a 2 por réplica (`LAKE_DUCKDB_MEMORY`, `LAKE_DUCKDB_THREADS`). A leitura passa pelo catálogo com uma chave de armazenamento **só de leitura**.

**Configurações:**
- `lake.catalogUrl`, `lake.warehouse`;
- `lake.s3Endpoint`, `lake.s3Region`, `lake.s3UseSsl`, `lake.s3KeyId`, `lake.s3Secret`;
- `lake.influxDays` (padrão 90).

**O histórico mais antigo que a janela do InfluxDB vem do lake automaticamente.** O corte nunca passa do último
commit do gravador do lake (conferido uma vez por minuto), e um dia que o lake não consegue servir é lido do InfluxDB (D95).
- `queryBuckets` (agregados) e as leituras brutas de séries mandam ao lake os dias inteiros antes de `agora - lake.influxDays`.
- As respostas mantêm as mesmas colunas, filtros e resultados. Isso foi conferido contra o InfluxDB no mesmo período: mesmos buckets, mesmos pontos.

**Exportações** (os downloads CSV, JSON e Parquet de Dispositivos › Consulta, `GET /api/timeseries/v0.4/.../export`) seguem a mesma regra. Cada dia antes da janela é escrito pelo DuckDB a partir do lake, com exatamente as colunas e a ordem da tabela do InfluxDB, então um download que abrange os dois continua alinhado. Conferido: as mesmas linhas do InfluxDB para o mesmo dispositivo e dia. O botão **Abrir na Análise de dados** da Consulta abre a mesma seleção em SQL.

**Desenvolvimento no host:** uma API rodada por `pnpm dev` no host alcança o lake em localhost. O `apps/api/.env` define `LAKE_CATALOG_URL=http://localhost:8182/catalog` e `LAKE_S3_ENDPOINT=localhost:3900` (o Garage publica a 3900 em 127.0.0.1); eles substituem as configurações (ambiente primeiro), e o contêiner da API define os nomes dos serviços. Suba a stack com `DEV_PROFILES="lake" pnpm dev`.

### SQL (D90)

Os endpoints SQL:
- `POST /api/orgs/:org/lake/sql` (app Análise de dados);
- `POST /api/v1/lake/sql` (chave de API com o escopo `lake`).

**Isolamento:** cada consulta roda numa conexão própria, onde as views já estão filtradas para a org de quem chama: `readings`, `devices`, `installations`, `assets`, `teams`, `organizations`, `device_models`, `sensor_types`. O parser do próprio DuckDB confere a instrução **envolvida** (`json_serialize_sql`). Ela tem de ser um único SELECT que só cite essas views ou as próprias CTEs, com:
- nenhum prefixo de catálogo ou schema;
- nenhuma função de tabela (`read_parquet`, `glob`, `query`…);
- nenhuma função de configuração ou de sistema.

`test/lake-sql.test.ts` cobre as tentativas de escape.

**Limites:**
- 60 s por consulta;
- respostas JSON param em 10.000 linhas;
- `format: csv | parquet` devolve até 5.000.000 de linhas como arquivo, transmitido do disco.

**Medição:** o perfil do DuckDB informa os bytes lidos por cada consulta (D91).

**O acesso direto pelo seu próprio DuckDB ou Spark** passa pelo catálogo, mas precisa de credenciais de armazenamento. O Garage não tem STS, então o Lakekeeper não consegue fornecer chaves temporárias. O Ceph RGW consegue. Até lá, use o endpoint SQL ou as exportações de dados.

## Exportações de dados (D91, primeiro conector)

Integrações › Exportações de dados (`transport.lake_exports`, o gravador as executa):
- cada dia UTC encerrado vira um arquivo Parquet em `s3://{bucket}/{prefixo}/date=AAAA-MM-DD/readings.parquet`;
- ele vai para o bucket compatível com S3 da própria org (AWS S3, interoperabilidade do Google Cloud Storage, MinIO, Ceph, Garage);
- até 31 dias por exportação por rodada, então uma exportação nova se atualiza aos poucos;
- a chave secreta fica criptografada (`SECRETS_KEY`);
- os bytes enviados contam como `lake.download_bytes`.

## Como operar

**Local** (`infra/docker`): rode `docker compose --profile lake up -d`. Isso sobe `lake-postgres`, `lakekeeper-migrate`, `lakekeeper` (porta 8182 no host), `lake-init` (bootstrap e warehouse no bucket `lake` do Garage) e `lake`. A inicialização do Garage cria duas chaves a partir de valores fixos de desenvolvimento local: a do gravador (leitura e escrita) e a da API (só leitura). Depois coloque a chave de leitura em Administração › Configurações › Data lake.

**Uma máquina** (`deploy/node`): use o perfil `lake`, com os mesmos serviços mais um Garage de um nó. Defina estes valores no `.env` (nunca impressos, nunca versionados):

| Variável | Valor |
| --- | --- |
| `LAKE_GARAGE_RPC_SECRET` | `openssl rand -hex 32` |
| `LAKE_S3_KEY_ID`, `LAKE_S3_READ_KEY_ID` | `GK` + `openssl rand -hex 12` |
| `LAKE_S3_SECRET`, `LAKE_S3_READ_SECRET` | `openssl rand -hex 32` |
| `LAKEKEEPER_ENCRYPTION_KEY` | `openssl rand -hex 32` |
| `LAKE_PG_PASSWORD` | uma senha |

**Kubernetes** (Helm `lake.enabled: true`, `templates/lake.yaml`): o Lakekeeper, o Job `zc8-lake-init` (hook de post-install/upgrade) e o gravador. Crie os Secrets antes:
- `zc8-lake`: `LAKEKEEPER__PG_DATABASE_URL_READ`, `LAKEKEEPER__PG_DATABASE_URL_WRITE`, `LAKEKEEPER__PG_ENCRYPTION_KEY`;
- `zc8-lake-s3`: `LAKE_S3_KEY_ID`, `LAKE_S3_SECRET`.

O bucket é um `ObjectBucketClaim` do Rook-Ceph, ou qualquer bucket S3.

**Carregue o histórico de um InfluxDB existente uma vez.** É só leitura na origem e copia um dia por consulta, dividindo um dia que o InfluxDB recusa em metades até 15 minutos. Rodar de novo retoma depois do último dia feito (`zc8.backfill.{org}`).

```sh
INFLUX_TOKEN=... docker compose --profile lake run --rm -e INFLUX_TOKEN lake backfill \
  --org <uuid da org> --from 2026-01-22 --influx-url https://<influxdb> --database iot_sensors
```

**Depois da carga, ligue a janela de 90 dias** em cada banco do InfluxDB. A API já lê os dias mais antigos do lake:

```sh
influxdb3 update database --database iot_sensors --retention-period 90d
```

**Comandos avulsos:** `lake maintain [--dry-run]`, `lake context`, `lake export`.

## Tamanhos

**Medido em 08/12/2026** no histórico de produção de uma org:
- de 22/01/2026 a 07/12/2026 são 15,9 milhões de leituras;
- isso dá **58 MiB no lake** (cerca de 4 bytes por leitura após a compactação);
- um dia típico tem cerca de 31.000 leituras e 150 kB.

Nesse ritmo, um ano de um campus fica bem abaixo de 1 GB.
Bancadas de teste e veículos (centenas de Hz) é que precisam de armazenamento dedicado.

## InfluxDB ou lake: tamanho, período, velocidade

**Medido em 09/12/2026.** O mesmo histórico, e as mesmas consultas, no InfluxDB 3 Core de produção (pela rede) e no
lake local (DuckDB dentro da API, aquecido). Os tempos são a mediana de 2–3 execuções.

| | InfluxDB 3 Core | Lake |
| --- | --- | --- |
| Tamanho | 503 MB, 65.338 arquivos, 16,2 M leituras | 63 MiB, 1.009 arquivos, 15,9 M leituras (cerca de 8× menor) |
| 1 dispositivo, 1 dia, bruto | 0,06 s | 0,03 s |
| Todos os sensores, 1 dia, por hora | 0,07 s | 0,02 s |
| 30 dias, por hora | **recusado** (limite de 432 arquivos do Core) | 0,02 s |
| 11 meses, por dia | **recusado** | 0,4–0,7 s |
| Últimos minutos | sim | até 10 min atrás (intervalo de commit) |
| Primeira consulta após iniciar | -- | cerca de 1,4 s (catálogo e metadados) |

O que se conclui:
- **O InfluxDB é para o agora:** os últimos minutos (o lake atrasa até 10 min), gráficos ao vivo e janelas curtas. O
  Core não responde a intervalos longos numa consulta só, por isso as leituras de histórico já vão por dia.
- **O lake é para o histórico:** a partir de cerca de um dia ele é tão rápido quanto o InfluxDB ou mais, cerca de 8×
  menor, e responde a intervalos longos numa consulta só.
- **Então o período do InfluxDB pode ser curto (D95).** `lake.influxDays` decide onde as leituras mudam; a retenção de
  cada banco do InfluxDB tem de ser **maior** que ele, ou os dias entre os dois voltam vazios. Decidido:
  `lake.influxDays` **3**, retenção do InfluxDB de **7 dias** para todas as classes no SaaS (um gravador do lake parado
  não precisa de mais: o DATA guarda 72 h e ele recupera); **30 dias** num site, onde o InfluxDB é também o buffer
  longo. Os bancos de 365 dias do InfluxDB (D79) ficam redundantes. A produção fica como está até o backfill ser
  conferido (D89).
- Por que não o JetStream para a parte recente: o DATA (72 h) é um log. Ele reproduz um dispositivo a partir de um
  horário, mas não agrupa nem agrega muitos dispositivos ("40 medidores, médias de 5 minutos, últimas 6 h"); a API
  teria de decodificar e somar cada mensagem sozinha, por gráfico. O KV `LAST` (último valor) e o `rt.*` (ao vivo) já
  vêm do NATS.
- O lake local leu do Garage na mesma máquina; num armazenamento de objetos pela rede (Rook-Ceph, um bucket na
  nuvem), some latência por arquivo. A compactação diária mantém isso em poucos arquivos por dia.

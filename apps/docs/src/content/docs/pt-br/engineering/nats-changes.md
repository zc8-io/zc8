---
title: "NATS: mudanças e lacunas"
description: "Cada desvio do projeto do NATS e cada lacuna encontrada ao construí-lo."
---

Formato: o quê, por quê, onde. Só o que ainda não está decidido pelos arquivos de referência fixos.

## 2026-11-11 — `max_file_store`/`max_mem_store` aumentados (compose local)

**O quê:** no `infra/nats/nats.conf`, `jetstream.max_file_store` é `13G` e `max_mem_store` é `1280M`, não os
`4G`/`256M` que o §9 especifica.

**Por quê:** o `01-bootstrap-auth.sh` (a fonte fixa da verdade das permissões) define os tetos de JetStream da
conta `APP` como `--js-disk-storage 12GiB --js-mem-storage 1GiB`. O NATS confere os limites de JetStream declarados
de uma conta contra a capacidade real configurada no servidor no momento de habilitar a conta, não só no uso —
com `max_mem_store: 256M`, o servidor se recusou a habilitar o JetStream para a `APP` (`insufficient memory
resources available`); aumentar só esse valor revelou a mesma falha para o disco (`insufficient storage resources
available`), já que `max_file_store: 4G` também é menor que o teto de 12GiB da conta. Qualquer um dos erros
significa que o `nats-init` não consegue criar stream algum — nada no escopo da conta funciona até os dois tetos do
servidor cobrirem o que a conta pode reservar. Os números 4G/256M do §9 não cabem no que o script fixo exige; não
é um caso em que alguma fonte da verdade precisasse mudar, só a nota de dimensionamento do compose local no §9
precisa alcançá-lo. São tetos que o servidor impõe, não disco/RAM reservados de antemão — o uso real fica em
~3,1GiB, segundo o próprio comentário do 03-streams.sh. 13G/1280M deixam folga acima dos tetos de 12GiB/1GiB da
conta para os buckets KV/SVC, que também contam nesses mesmos tetos do servidor.

**Onde:** `infra/nats/nats.conf`.

## 2026-11-11 — o compose local roda um cluster NATS real de 3 nós, não 1 nó

**O quê:** o `infra/docker/docker-compose.yaml` roda três instâncias de servidor `nats` (`nats-1`, `nats-2`,
`nats-3`, em cluster), não o único serviço `nats` que o §9 descreve. Todas compartilham o mesmo volume `nats-keys`
(operador/contas valem para o cluster todo, não por nó) e o mesmo `nats.conf`, parametrizado por nó via
`NATS_SERVER_NAME`/`NATS_ROUTE_1`/`NATS_ROUTE_2`. Expostas na máquina como `4222`/`4232`/`4242` (cliente),
`4223`/`4233`/`4243` (websocket), `8222`/`8223`/`8224` (monitoramento) — seguindo a numeração de portas
`URLS`/`SVC_URLS` do próprio `infra/nats/reference/test_grants.py` (`:4222`, `:4232`, `:4242`), não um número
escolhido por mim.

**Por quê:** o `03-streams.sh` (a fonte fixa da verdade do armazenamento) fixa `--replicas 3` para INGEST, DATA,
COMMANDS e os buckets KV LAST/GAPS — correspondendo ao "3 servidores, JetStream R3" da produção. Um único servidor
NATS se recusa a criar um stream R3 (`replicas > 1 not supported in non-clustered mode`), então o `nats-init` não
consegue dar certo contra um nó, seja qual for o dimensionamento dos limites de armazenamento da conta/servidor. O
script fixo não deixa opção R1 para esses streams; montar um cluster real de 3 nós localmente é o que de fato o
satisfaz sem mexer no número de réplicas dos streams, que a regra 11 reserva para uma exceção documentada, não um
contorno silencioso. A lista fixa de 3 URLs do próprio `test_grants.py` (até dentro do que a docstring dele chama
de `test/local-cluster.sh`) é uma confirmação independente de que este era o formato local pretendido — a Fase 2
precisa dele de qualquer forma para rodar essa suíte.

**Onde:** `infra/docker/docker-compose.yaml`, `infra/nats/nats.conf` (acrescentado um bloco `cluster {}` com
`server_name`/`routes` interpolados por variáveis de ambiente, presente sempre — inofensivo para uma hipotética
publicação futura com um nó só, já que uma lista de rotas vazia/só consigo mesmo simplesmente nunca encontra um par).

## 2026-11-11 — `cluster.no_advertise: true` (só no compose local)

**O quê:** o bloco `cluster {}` do `infra/nats/nats.conf` tem `no_advertise: true`, que nem aparece no §9 (o §9 é
anterior à descoberta do cluster de 3 nós acima).

**Por quê:** sem ele, a mensagem de protocolo `INFO` de cada nó divulga o próprio IP interno do Docker (ex.
`172.19.0.4:4222`, da rede bridge `telemetry`) a todo cliente que se conecta, via `connect_urls` — a consciência de
cluster padrão do NATS, para os clientes poderem fazer failover para qualquer membro. Um cliente que se conecta a
partir da *máquina* (não de outro contêiner) pelo `127.0.0.1:4222` encaminhado não tem rota alguma para
`172.19.0.4`; descobri isso quando as verificações `rejected()` do `grants_test.go` (e, antes disso, o binário de
teste inteiro) levavam ~12-14s cada em vez de falhar em milissegundos — o `go test -v` continuava mostrando
`=== RUN` para cada subteste sem nada obviamente errado até a suíte estourar um timeout de 60s e entrar em panic
com um dump completo de goroutines. Foi esse dump que mostrou: uma goroutine presa em `net.(*netFD).connect`
discando `172.19.0.4:4222`, bem além do `nats.Timeout(4*time.Second)` que eu tinha definido no cliente, que só
limita a *primeira* discagem, não uma descoberta pelo servidor no meio do handshake. O `no_advertise` impede um nó
de divulgar endereços dos membros do cluster aos clientes — cada cliente fica no nó único que discou
originalmente, sem failover automático entre membros. A produção real não tem esse problema (cada nó lá tem um
endereço roteável real por nó, não um IP de bridge do Docker); é puramente um efeito colateral de encaminhar 3
contêineres para o loopback de uma máquina no compose local, então desligá-lo localmente não custa nada de que a
produção precise.

**Onde:** `infra/nats/nats.conf`.

## 2026-11-12 — sem toolchain de protobuf neste repositório; os envelopes são structs Go em JSON

**O quê:** o `packages/go-proto` define `IngestEnvelope`, `DecodedPayload`, `CommandEnvelope`, `CommandAck`,
`ServiceEvent` (e os formatos compactos `RtPoint`/`EvtMessage`/`GapsState`/`LastState`) como structs Go simples
com tags `json`, não tipos protobuf gerados.

**Por quê:** o §11 diz "mantenha os protobufs existentes; acrescente campos em vez de novos envelopes" — mas não
existe arquivo `.proto` em lugar nenhum deste repositório, não há diretório `packages/proto`, e nem `protoc` nem
`buf` estão instalados. Não há nada para manter. Montar um pipeline protoc/buf do zero não era exigido pela
verificação de nenhuma fase, então o `packages/go-proto` cumpre o mesmo papel (um tipo compartilhado por envelope,
um lugar para mudar) com codificação JSON. Trocar para protobuf de verdade depois só mexe nas chamadas
`Marshal`/`Unmarshal` deste pacote — nunca nos subjects, streams ou serviços que os publicam/consomem.

**Onde:** `packages/go-proto` (pacote novo).

## 2026-11-12 — `packages/go-infra/nats` criado agora, não antes

**O quê:** o helper Go compartilhado de conexão ao NATS que o §5 pede para todo serviço usar (creds, CA raiz, TLS
primeiro, reconexão com jitter, `Name("<serviço>-<instância>")`, drenar no sinal) não existia antes da Fase 3. O
`services/nats-auth` (Fase 2) ainda faz a própria chamada `nats.Connect` e foi deixado como está em vez de ser
mexido no meio da fase para adotar o novo helper; é uma exceção estreita e intencional. O `services/parser` e o
`tools/device-sim` (Fase 3) usam o helper compartilhado desde o início. Vale revisitar a chamada de conexão do
nats-auth na passagem final da Fase 9.

**Por quê:** nada tinha dois serviços Go falando com o NATS até a Fase 3, então não havia o que compartilhar. O
helper também corrige duas lacunas da versão embutida no nats-auth: sem jitter na reconexão (`ReconnectWait` fixo
de 2s) e sem nome por instância (`Name("nats-auth")`, não `Name("nats-auth-<instance>")`) — as duas citadas no §5
("reconexão infinita com jitter", `Name("<serviço>-<instância>")`).

**Onde:** `packages/go-infra/nats` (pacote novo).

## 2026-11-12 — a consulta de perfil de dispositivo (parser) é um arquivo stub, a mesma lacuna da identidade do nats-auth

**O quê:** o `StubDeviceProfiles` do `services/parser/internal/devices.go` lê dispositivo ->
org/time/visibilidade/device_model/device_submodel de um arquivo JSON (variável `DEVICE_PROFILES`, cache de 60s),
não do Postgres.

**Por quê:** o §8 diz que o parser precisa de "dispositivo -> time, visibilidade, perfil (Postgres, cache de 60s)"
— mas, como a lacuna já documentada do `services/nats-auth/internal/identity.go`, ainda não existe neste
repositório uma tabela de dispositivos com colunas de org/time/visibilidade (sem integração com o Better Auth, sem
esse esquema no Postgres). A interface `DeviceProfiles` é a costura: troque o stub por uma implementação apoiada no
Postgres sem mexer em `internal/consumer.go` nem em `internal/decode.go`.

**Onde:** `services/parser/internal/devices.go`; fixture de desenvolvimento local commitada em
`infra/nats-auth-dev/device-profiles.json` (não secreta — um mapa de id de dispositivo -> metadados de roteamento,
sem credenciais).

## 2026-11-12 — o `tools/device-sim` se autentica com um arquivo de creds de serviço, não com o fluxo do token zd1_

**O quê:** o `tools/device-sim` se conecta com `NATS_CREDS` (um arquivo de creds simples, ex. o papel `adapters`) e
publica direto em `ingest.{org}.{device}`, em vez de fazer o protocolo real de dispositivo do §6 (JWT sentinela +
`auth_token: zd1_{device}_{secret}`, resolvido pelo callout `nats-auth`).

**Por quê:** o `services/nats-auth` ainda não está publicado como um serviço permanente no docker-compose (veja a
próxima entrada) — ele só roda como subprocesso de teste dentro do `grants_test.go`. Subi-lo só para deixar o
`device-sim` entrar do jeito "real" provaria de novo o auth callout, que as 43 verificações de concessões da Fase 2
já cobrem por completo; o trabalho real do `device-sim` na Fase 3 é gerar tráfego INGEST realista para o parser
decodificar, e uma publicação com creds de serviço faz isso de forma idêntica do ponto de vista do parser (ele não
sabe nem se importa com quem publicou uma mensagem). Vale revisitar quando o `nats-auth` for um serviço permanente
(Fase 9, ou quando o trabalho de navegador da Fase 8 precisar dele rodando continuamente) para o `device-sim` também
fazer teste de carga no caminho do callout.

**Onde:** `tools/device-sim/main.go`.

## 2026-11-12 — o `nats-auth` ainda não é um serviço permanente no docker-compose

**O quê:** o `infra/docker/docker-compose.yaml` da Fase 1 não roda o `nats-auth` como serviço de longa duração (o
§9 pede `nats-auth ×2`). Hoje ele só roda como um subprocesso que o `grants_test.go` sobe e derruba a cada execução
de teste.

**Por quê:** a verificação declarada de nenhuma fase exige que ele rode continuamente ainda — a verificação da Fase
2 é "todas as 43 verificações de concessões passam", satisfeita pelo próprio subprocesso do teste. A Fase 3
também não precisa dele (veja a entrada do `device-sim` acima). Publicá-lo de verdade exige um par de chaves stub
do Better Auth de desenvolvimento local commitado (o `BETTER_AUTH_PUBKEY` do nats-auth é um requisito obrigatório
na inicialização), além do arquivo de identidades no formato de device-profiles, que é mais configuração do que a
verificação de qualquer uma das fases pede. Adiado para a Fase 8 (autenticação no navegador) ou a Fase 9 (passagem
final do `docker compose up`), a que primeiro precisar de um callout rodando continuamente, em vez de ser construído
por especulação agora.

**Onde:** `infra/docker/docker-compose.yaml` (ainda não alterado para isto).

## 2026-11-12 — a imagem Docker do `services/parser` roda como root, não como um `appuser` sem privilégios

**O quê:** diferente do padrão `appuser` sem privilégios do `services/input/mqtt/Dockerfile`, o estágio final
scratch do `services/parser/Dockerfile` não tem diretiva `USER` (então roda como root, o único usuário que o
scratch tem).

**Por quê:** o `NATS_CREDS` é uma montagem de volume com subpath do `parser.creds`, que o
`infra/nats/reference/01-bootstrap-auth.sh` (fixo) escreve com `0600 root:root` dentro do volume `nats-keys`. Um
leitor sem privilégios não consegue abri-lo, e o Docker Compose local não tem um equivalente do `fsGroup` do
Kubernetes para relaxar isso em um volume de Secret montado (que é como a produção presumivelmente concilia um
contêiner de privilégio mínimo com um arquivo de creds de root). O contêiner do `infra/docker/nats-init` esbarra
exatamente na mesma restrição ao ler o `admin.creds` e também é root (o usuário padrão da imagem `natsio/nats-box`)
— isto só torna explícita para o `parser` a mesma troca já aceita, em vez de remover a diretiva `USER` em silêncio
sem explicação.

**Onde:** `services/parser/Dockerfile`.

## 2026-11-12 — só um adaptador HTTP foi construído; os adaptadores MQTT/gRPC foram adiados, não migrados

**O quê:** a Fase 4 acrescenta o `services/input/http` (novo), publicando em `ingest.{org}.{device}` com ack antes
do ack para cima exatamente como no §1/§4. O `services/input/mqtt` e o `services/bridge/chirpstackv4` existentes
não foram tocados -- eles ainda decodificam e escrevem direto no InfluxDB3 (o pipeline anterior ao novo projeto
do NATS que este `CLAUDE.md` documenta), não via `ingest.>`.

**Por quê:** a verificação da fase 4 no §10 só cita uma entrada HTTP ("a entrada HTTP devolve 2xx só depois do ack
do JetStream..."). O `services/input/mqtt` é um caminho de produção real e funcionando para os dispositivos
LoRaWAN/MQTT existentes; religá-lo para publicar conteúdos brutos em `ingest.>` e apagar o próprio passo de
decodificação (agora duplicado pelo `services/parser`) é uma migração real de infraestrutura em uso, não algo a
fazer por especulação junto com a construção de um adaptador novo do zero. Construir o `services/input/http` do
zero contra o novo contrato, deixando o caminho MQTT que funciona em paz até estar explicitamente no escopo, evita
mexer em algo que não está quebrado e ainda satisfaz a verificação declarada.

**Onde:** `services/input/http` (novo); `services/input/mqtt`, `services/bridge/chirpstackv4` sem mudança.

## 2026-11-12 — o adaptador HTTP não consegue verificar "o stream INGEST existe" ao iniciar

**O quê:** o `services/input/http/main.go` não tem equivalente da verificação de existência `js.Stream(ctx,
"INGEST")` que o `services/parser` faz ao iniciar. Um stream ausente/mal configurado só aparece na hora da
requisição (o mesmo caminho de erro do `js.Publish` de quando o NATS está fora -- os dois respondem 503).

**Por quê:** tentei a mesma verificação que o `services/parser` faz e ela falhou na hora nos testes: `nats:
permissions violation: Permissions Violation for Publish to "$JS.API.STREAM.INFO.INGEST"`. A tabela de permissões
do §4 é explícita: "`adapters` não tem `$JS.API`: pode publicar no INGEST e receber o ack, nada mais" --
confirmado do jeito difícil. Publicar com ack em si não precisa de `$JS.API` (é uma publicação core em um subject
ligado a um stream mais a espera da resposta de ack do servidor), só chamadas de introspecção somente leitura como
`STREAM.INFO` precisam, e os `adapters` são deliberadamente proibidos de todas. Isto é território do §11: as
permissões de referência são fixas, então o código muda, não o contrário.

**Onde:** `services/input/http/main.go`.

## 2026-11-12 — Garage, não MinIO, para o armazenamento de upload compatível com S3 do §7/§9

**O quê:** o `infra/docker/docker-compose.yaml` roda o `dxflrs/garage:v1.0.1` (um nó, `replication_factor = 1`)
para o bucket `uploads`, não o MinIO.

**Por quê:** o §9 permite explicitamente os dois ("garage (ou MinIO)"), e o MinIO foi tentado primeiro pela
inicialização mais simples por variáveis de ambiente — mas toda imagem do MinIO tentada (`minio/minio`, `minio/mc`,
tanto `:latest` quanto tags de release fixadas, no Docker Hub e em `quay.io/minio/*`) devolveu "pull access
denied" / 401, confirmado na prática. As imagens do MinIO agora exigem login no Docker Hub até para baixar
anonimamente, o que o compose local não pode supor. A imagem `dxflrs/garage` do Garage é baixada livremente e fala
a mesma API S3 que o cliente `minio-go` do `services/input/upload` já usa — voltar é uma mudança só no
`docker-compose.yaml`/`garage.toml`, não no código, se a política de acesso do MinIO reabrir.

**Onde:** `infra/docker/docker-compose.yaml`, `infra/garage/garage.toml` (novo), `infra/docker/garage-init/*`
(novo — veja as duas próximas entradas para por que é uma imagem separada e o que a sequência de inicialização dela faz).

## 2026-11-12 — uma imagem `garage-init` separada, porque a imagem do próprio Garage não tem shell

**O quê:** o `infra/docker/garage-init/Dockerfile` constrói uma imagem mínima `alpine` + `bash` só com o binário
`/garage` copiado, em vez de reaproveitar o `dxflrs/garage:v1.0.1` direto para o passo de inicialização como o
`nats-init` reaproveita o `natsio/nats-box` para a inicialização do próprio NATS.

**Por quê:** a imagem `dxflrs/garage` não tem shell algum (`docker run ... --entrypoint sh` falha com "executable
file not found") — confirmado na prática. A inicialização precisa de várias chamadas sequenciais da CLI `garage`
(descobrir o id do nó, atribuir + aplicar o layout, criar o bucket, importar a chave, conceder acesso) com novas
tentativas enquanto espera o servidor subir, o que exige um shell. O mesmo raciocínio do
`infra/docker/nats-bootstrap/Dockerfile` empacotando o `nsc` em alpine por um motivo análogo, só que descoberto do
jeito difícil em vez de previsto.

**Onde:** `infra/docker/garage-init/Dockerfile`, `infra/docker/garage-init/entrypoint.sh`.

## 2026-11-12 — o id/segredo da chave de acesso do Garage precisa seguir os formatos estritos dele

**O quê:** a chave fixa de desenvolvimento do `infra/docker/garage-init/entrypoint.sh` é
`GKa1b2c3d4e5f6a1b2c3d4e5f6` / `ad59312d1d7f1e007e0e43253a45ecd6e71316e801efe7dd464bdb2ab8fe33f9` — não uma string
qualquer.

**Por quê:** o `garage key import <id> <secret>` rejeita qualquer outra coisa: o id precisa ser `"GK"` + 24
caracteres hex, o segredo exatamente 64 caracteres hex ("Invalid key format" caso contrário) — descoberto tentando
uma string descritiva simples primeiro e lendo o erro. Também descoberto na prática: o flag `--rpc-host` do
`garage` precisa de um IP literal, não do nome DNS do serviço do compose (`garage`) — ele falha na análise com
"Invalid RPC remote node identifier" com um nome de host, mesmo a string sendo bem formada no resto — então o
entrypoint resolve o IP do `garage` via `getent hosts` primeiro.

**Onde:** `infra/docker/garage-init/entrypoint.sh`.

## 2026-11-12 — um pedaço reenviado (já processado) recebe um 201 novo, não um 200 em cache

**O quê:** a verificação `PutIfAbsent` do `services/input/upload` só vê um pedaço como "já existe" se o objeto S3
dele ainda estiver presente. O `ProcessChunk` do `internal/worker.go` apaga o objeto assim que todo registro nele
foi republicado (o marcador de "concluído" descrito no §7) — então reenviar por POST a *mesma* `Idempotency-Key`
depois desse ponto guarda um objeto novo e republica de novo, respondendo `201` uma segunda vez em vez do `200` que
o §7 descreve para "essa chave já existe".

**Por quê:** verifiquei que isso não perde de fato a propriedade "repetir um upload não muda nada" que a fase 5 do
§10 pede: a republicação usa o mesmo `Nats-Msg-Id` (`{device}-{seq}`) nas duas vezes, então a janela de dedup de 2
minutos do próprio JetStream INGEST junta a nova tentativa — confirmado reenviando logo depois de um backfill bem
sucedido e vendo a contagem de mensagens do stream DATA ficar estável. Fora dessa janela de 2 minutos, uma nova
tentativa muito atrasada *republicaria* e decodificaria uma segunda vez, mas o próprio §7 diz que isso não é
problema ("Duplicatas são inofensivas: o InfluxDB identifica um ponto por measurement + tags + timestamp"). Manter
o objeto S3 indefinidamente depois do sucesso só para servir um `200` cosmeticamente correto em uma nova tentativa
atrasada que quase certamente nunca acontece não vale o armazenamento/controle extra; documentando o
comportamento real aqui em vez disso.

**Onde:** `services/input/upload/internal/worker.go`, `services/input/upload/main.go`.

## 2026-11-12 — sem endpoint `GET /api/devices/{id}/gaps`; o device-sim não consulta nenhum

**O quê:** o endpoint "o dispositivo pergunta `GET /api/devices/{id}/gaps` ... depois de reconectar" do §7 não
existe na `apps/api`. Em vez disso, o `tools/device-sim --upload` envia exatamente os números de sequência que ele
mesmo passou para `--drop` durante a execução — ele já sabe o que descartou, então nunca precisa perguntar o que
falta.

**Por quê:** esse endpoint pertence à `apps/api` (Bun/Elysia, TypeScript) e precisaria de um cliente KV do NATS ali
(`@nats-io/kv`) que ainda não existe neste repositório — uma linha separada e maior que o escopo só em Go desta
fase, e a verificação de nenhuma fase o exige (a fase 5 do §10 só pede que o `device-sim --upload` envie os
intervalos descartados e que o GAPS esvazie, o que acontece sem este endpoint). O `services/parser` já mantém o KV
GAPS corretamente, seja quem for que o leia; acrescentar o endpoint HTTP de leitura fica adiado, não bloqueado por
nada construído até aqui.

**Onde:** ainda não construído (`apps/api`); o `tools/device-sim/main.go` controla os próprios descartes.

## 2026-11-12 — a nova saída InfluxDB3 do stream DATA fica em `services/output/data-influxdb3`

**O quê:** o consumidor "out-influxdb3" do §8 é um serviço novo em `services/output/data-influxdb3`, não em
`services/output/influxdb3`.

**Por quê:** o `services/output/influxdb3` já existe neste repositório para um pipeline diferente e sem relação
que divide o monorepo (a telemetria de barramento CAN do próprio ZC2X, consumindo o stream `ZC2X_TELEMETRY`,
módulo `the earlier zc2x repository: ...`) -- a mesma colisão de nomes já notada para o simulador do
`services/input/nats` no reconhecimento da Fase 3. O novo serviço escreve os registros `DecodedPayload`
decodificados como pontos `sensor_data` usando exatamente a mesma convenção de measurement/tags que o escritor do
próprio `services/input/mqtt` e o `CLAUDE.md` deste repositório já documentam (`sensor_type`, `device_model`,
`device_id`, `provider`, `dev_eui`) no mesmo banco `iot_sensors` -- então os pontos dos dois pipelines são
indistinguíveis no armazenamento, seja qual tiver decodificado uma leitura.

**Onde:** `services/output/data-influxdb3` (novo).

## 2026-11-12 — o `nats-auth` vira um serviço permanente no docker-compose; o `device-sim` abandona o atalho das creds de serviço

**O quê:** o `infra/docker/docker-compose.yaml` agora roda `nats-auth-0`/`nats-auth-1` continuamente (o
"nats-auth ×2" do §9), e o `tools/device-sim` entra com o protocolo real de dispositivo do §6 (JWT sentinela +
`zd1_{device}_{secret}`) em todos os modos, não só no `--upload`. As duas lacunas documentadas antes ("o
`tools/device-sim` se autentica com um arquivo de creds de serviço" e "o `nats-auth` ainda não é um serviço
permanente no docker-compose") são resolvidas por esta entrada, não substituídas por uma nova.

**Por quê:** o `--reply-commands` da Fase 7 precisa assinar `cmd.{org}.{device}` -- uma permissão que só o papel
`device` tem (tabela do §4); as creds de `adapters` que as Fases 3/4 usaram por conveniência não conseguem isso.
Obter um JWT de usuário real com escopo de dispositivo significa passar pelo callout de verdade, então o
`nats-auth` precisou virar um serviço permanente em vez de um subprocesso por teste. Precisava de um
`BETTER_AUTH_PUBKEY` (requisito obrigatório de inicialização do nats-auth) que ainda não existia:
`infra/nats-auth-dev/ba-dev.{pub,priv}.pem` é um par de chaves Ed25519 recém-gerado, commitado e claramente marcado
como só para desenvolvimento local (não é o Better Auth real) -- a mesma convenção de "commitar segredos de
desenvolvimento em texto aberto" que este repositório já usa em outros lugares (veja o comentário do
`influxdb3-explorer` no `docker-compose.yaml`). O `infra/nats-auth-dev/identities.json` (já criado na Fase 5 para a
verificação de dispositivo do próprio serviço de upload) já tinha tudo de que o `StubResolver` do nats-auth
precisa para este mesmo dispositivo de teste, reaproveitado como está.

**Onde:** `infra/docker/docker-compose.yaml` (`nats-auth-0`/`nats-auth-1`, novos); `services/nats-auth/Dockerfile`
(novo -- este serviço não tinha nenhum antes, já que só rodava como subprocesso do `grants_test.go`);
`infra/nats-auth-dev/ba-dev.pub.pem`, `infra/nats-auth-dev/ba-dev.priv.pem` (novos); `tools/device-sim/main.go`.

## 2026-11-12 — a nova tentativa do dispatcher disparada pelo online nunca mexe no estado de ack do JetStream

**O quê:** o `OnDeviceOnline` do `services/dispatcher/internal/dispatch.go` guarda e reenvia um
`proto.CommandEnvelope` (dados simples), não a `jetstream.Msg` original -- ele nunca chama `Ack`/`Nak` em nada.

**Por quê:** a primeira versão guardava a própria `jetstream.Msg` para que a nova tentativa de cortesia pudesse dar
Ack nela direto em caso de sucesso. Testar com `tools/device-sim --reply-commands` revelou uma condição de corrida
real: uma mensagem só pode receber ack *ou* nak uma vez por entrega; o `deliver()` já tinha dado Nak nela (foi
assim que ela parou em `pending`), então o Nak/Ack da própria tentativa de cortesia nessa mesma entrega foi
rejeitado pelo servidor (`nats: message was already acknowledged`), observado diretamente em
`/tmp/dispatcher0.log` durante os testes. A correção: a tentativa de cortesia agora é um "cutucar o dispositivo
mais cedo" sem efeitos colaterais, que nunca mexe no estado de ack; o ciclo de vida real da mensagem no JetStream
(ack/nak) fica exclusivamente com o `deliver()`, chamado só pelo laço principal de consumo em uma entrega *nova*.
Se o cutucão de cortesia der certo, o dispositivo só confirma de novo a reentrega natural quando ela chegar
(inofensivo, como todo outro caminho pelo menos uma vez deste projeto).

**Onde:** `services/dispatcher/internal/dispatch.go`.

## 2026-11-12 — o `evt.{org}.{device}.online` pode disparar mais de uma vez por reconexão real

**O quê:** nenhuma mudança de código aqui, uma observação registrada: com 2 réplicas do parser
(`parser-0`/`parser-1`), a primeira mensagem ao vivo de um dispositivo depois que o estado em memória de
"dispositivos conhecidos" das duas réplicas foi zerado (ex. os dois contêineres reiniciados) pode fazer *as duas*
réplicas decidirem independentemente "eu ainda não conhecia este dispositivo" e cada uma publicar o próprio
`evt…online` -- então o `OnDeviceOnline` do dispatcher pode rodar mais de uma vez para uma única transição real.

**Por quê:** o mapa `lastSeen` por réplica do `services/parser/internal/consumer.go` (Fase 3) nunca foi pensado
para ser um sinal exatamente-uma-vez entre réplicas -- o §3 já diz que "a ordem por dispositivo não é garantida
entre réplicas do parser" para o caminho de dados, e a mesma falta de coordenação entre réplicas vale para este
efeito colateral de emissão de evt. Confirmado inofensivo por construção: o `OnDeviceOnline` não faz nada quando o
`deliver()` já limpou o `pending[key]` em um ack real, e até um cutucão de cortesia extra bem sucedido só faz o
dispositivo confirmar de novo um comando que ele vai receber de novo naturalmente de qualquer forma. Não vale
acrescentar coordenação entre réplicas (uma trava, um flag "já anunciado" no KV) para eliminar a duplicata de um
efeito colateral que já é seguro receber duas vezes.

**Onde:** `services/parser/internal/consumer.go` (sem mudança, só o arquivo relevante).

## 2026-11-12 — o Better Auth real substitui o stub de query param do `/api/nats/connect`

**O quê:** a `apps/api` agora tem uma integração real com o `better-auth` (1.7.22) (`src/lib/auth.ts`, plugin de
organização com `teams.enabled: true`), tabelas reais em um novo esquema `auth` do Postgres, e a `apps/web` tem uma
página de login real + rotas protegidas por sessão + sair. O substituto por query params `userId`/`org` com que o
`GET /api/nats/connect` começou (veja a entrada anterior dele no CHANGES.md) acabou -- ele lê
`auth.api.getSession()` em vez disso.

**Por quê:** o usuário pediu isto diretamente, e isso fecha a maior lacuna documentada de toda esta construção
("não existe sistema de sessão/usuário em lugar nenhum"). Conferi `github.com/the earlier zc8 repository` primeiro
pela "integração com o Better Auth" dele para não duplicar trabalho -- era um JWT HS256 feito à mão com senhas
SHA-256 sem salt e ids numéricos de organização, não o pacote npm de verdade, então não havia nada para
reaproveitar além do vocabulário de nomes. O `defaultTeam.enabled` (uma opção do plugin de organização, padrão
`true`) precisou ser desligado explicitamente: ele cria automaticamente um time com o nome da organização em toda
chamada `createOrganization` e coloca o criador em silêncio *nesse* time em vez do time real criado logo depois --
descoberto inspecionando as linhas reais depois de uma primeira semeadura e vendo dois times, com o `team_member`
apontando para o errado.

**Onde:** `apps/api/src/lib/auth.ts`, `apps/api/src/db/auth/schema.ts` (novo), `apps/api/scripts/seed-auth.ts`
(novo, idempotente — 1 organização "imt", 1 time "racing", 1 usuário `admin@example.com`),
`apps/api/src/routes/nats.ts`, `apps/web/src/lib/auth-client.ts` (novo), `apps/web/src/lib/require-session.ts`
(novo), `apps/web/src/routes/login.tsx` (novo), `apps/web/src/routes/$org/$project/route.tsx` (barra superior de
entrar/sair), `apps/web/src/routes/$org/$project/{telemetry/route,maps,reports,live}.tsx` (as proteções
`beforeLoad` de fato -- deliberadamente não em `$org` nem no próprio `$org/$project`, que continuam públicos).

## 2026-11-12 — duas correções de framework necessárias para o Better Auth funcionar aqui

**O quê:** (1) o `module`/`moduleResolution` do `apps/api/tsconfig.json` mudou de `node16`/`node16` para
`preserve`/`bundler`. (2) o `apps/api/src/index.ts` monta o Better Auth sem caminho (`.mount(auth.handler)`), não
`.mount("/api/auth", auth.handler)`.

**Por quê:** (1) o `better-auth` é distribuído só como ESM (sem build CJS); com a resolução de módulos `node16`, o
TypeScript trata todo arquivo de um `package.json` sem `"type"` como CommonJS e recusa um `import` estático de um
pacote só ESM (`TS1479`). Acrescentar `"type": "module"` para corrigir isso quebrou ~40 *outros* arquivos da base de
código, que dependem de imports relativos sem extensão que a resolução `node16` exige que levem um sufixo `.js`
explícito quando o pacote é ESM — invasivo demais para o que deveria ser uma correção estreita, ainda que
importante. A resolução `bundler` (o padrão do template de projeto do próprio Bun) aceita os dois sem exigir
nenhuma das mudanças. (2) a forma com caminho `.mount(path, handler)` do Elysia tira o `path` da URL da requisição
antes de chamar o handler; o próprio handler do Better Auth espera a URL *completa*, incluindo o `basePath` dele
(padrão `/api/auth`), já que ele faz exatamente a mesma remoção internamente — remover duas vezes dava 404 em toda
requisição, pego testando `POST /api/auth/sign-up/email` diretamente antes de supor que a montagem "simplesmente
funcionava".

**Onde:** `apps/api/tsconfig.json`, `apps/api/src/index.ts`.

## 2026-11-12 — `AUTH_SECURE_COOKIES` / `NATS_JWT_ISSUER` separados do `APP_URL`

**O quê:** o cookie de sessão do Better Auth agora tem o próprio flag `advanced.useSecureCookies` (env
`AUTH_SECURE_COOKIES`, padrão `true`), e a claim `iss` do JWT do NATS para o navegador lê uma variável dedicada
`NATS_JWT_ISSUER` — nenhum dos dois reaproveita mais o `APP_URL`.

**Por quê:** os dois bugs vieram do mesmo erro original: apontar o `APP_URL` para `https://app.zc8.test` (necessário
só para satisfazer a verificação de emissor stub fixa no código do `services/nats-auth`) fez o Better Auth deduzir
"produção", o que definia cookies com o flag `Secure` que o navegador se recusa em silêncio a guardar em
`http://localhost` local. A primeira requisição de cadastro *parecia* bem sucedida (200, linha de usuário criada),
mas o cookie nunca chegava ao navegador em uma sessão real — pego inspecionando o cabeçalho `Set-Cookie` bruto, não
só o corpo da resposta. O `APP_URL` agora significa o que a própria documentação do Better Auth diz (o endereço real
desta API); o `NATS_JWT_ISSUER` leva a constante de fixture de teste, sem relação e já documentada.

**Onde:** `apps/api/src/lib/auth.ts`, `apps/api/src/routes/nats.ts`, `infra/docker/docker-compose.yaml` (env do
serviço `api`).

## 2026-11-12 — as identidades stub do nats-auth agora também conhecem o usuário/organização reais semeados

**O quê:** o mapa `memberships` do `infra/nats-auth-dev/identities.json` tem uma segunda entrada com a chave do id
do Better Auth do usuário real semeado (não "alice"), e o `infra/nats-auth-dev/device-profiles.json` tem um segundo
dispositivo na organização real semeada, para testes de ponta a ponta.

**Por quê:** o primeiro teste de login real provou a cadeia inteira até o próprio `services/nats-auth` negando a
conexão: o `sub`/`activeOrganizationId` do JWT do navegador agora são ids reais do Better Auth, que o
`STUB_IDENTITIES` do stub (com chaves de nomes de fixture de teste como "alice") nunca tinha visto. Esta é
exatamente a lacuna já documentada (o próprio comentário de cabeçalho do `services/nats-auth/internal/identity.go`:
"a produção precisa do Postgres... nenhum dos dois existe neste repositório ainda") aparecendo de forma concreta em
vez de abstrata -- acrescentar os ids reais à fixture é o destravamento pragmático; trocar o stub por um resolvedor
real apoiado no Postgres lendo `auth.member`/`auth.organization` diretamente é a correção real, ainda em aberto.

**Onde:** `infra/nats-auth-dev/identities.json`, `infra/nats-auth-dev/device-profiles.json`.

## 2026-11-12 — o `grants_test.go` agora exige os contêineres permanentes do `nats-auth` parados

**O quê:** o `services/nats-auth/grants_test.go` precisa ser rodado com `nats-auth-0`/`nats-auth-1` (o serviço
permanente da Fase 7, veja acima) parados -- `docker compose stop nats-auth-0 nats-auth-1` antes. Documentado no
topo do próprio arquivo de teste.

**Por quê:** tanto os 2 processos `nats-auth` que o teste sobe quanto os contêineres persistentes assinam
`$SYS.REQ.USER.AUTH` no mesmo queue group `"auth-callout"` -- o NATS balanceia entre *todos* os assinantes de um
queue group, seja qual processo os tenha iniciado. Confirmado rodando a suíte com os contêineres no ar: alguns
logins falharam com `Authorization Violation` porque foram roteados para um contêiner persistente cujo
`STUB_IDENTITIES` não conhece a organização/dispositivo/usuários de fixture aleatórios recém-gerados pelo teste.
Parar os contêineres durante a execução do teste (e ligá-los de novo depois -- logs conferidos limpos depois) é a
correção certa: na produção real há exatamente um conjunto de réplicas do `nats-auth`, então essa colisão é puramente
um artefato de a suíte de teste montar as *próprias* réplicas separadas para isolamento, o que só funcionava porque
antes não existia uma instância persistente para competir.

**Onde:** `services/nats-auth/grants_test.go` (só comentário, sem mudança de comportamento).

## 2026-11-12 — o `GET /api/nats/connect` devolve `sentinelCreds`, não um `sentinelJwt` solto

**O quê:** a resposta do `apps/api/src/routes/nats.ts` tem um campo `sentinelCreds` (o conteúdo completo do arquivo
`sentinel.creds` -- JWT e seed da nkey juntos), não o `sentinelJwt` literal que o §4 cita.

**Por quê:** descoberto construindo a conexão real do navegador: o `jwtAuthenticator(jwt, seed?)` do
`@nats-io/nats-core` também precisa da seed para assinar localmente o desafio de nonce do servidor -- sem ela, a
conexão nem chega ao ponto em que o auth callout é chamado. Todo serviço Go já faz o equivalente via
`nats.UserCredentials(path)` (arquivo de creds inteiro); o `credsAuthenticator(credsBytes)` é o paralelo exato do
`@nats-io/nats-core` para o navegador. Entregar a seed do sentinela não custa nada (§4: "sem permissão alguma" --
zero permissões próprias; é a resposta por conexão do auth callout que de fato concede algo), então não há motivo
de segurança para não servir o arquivo inteiro. Verificado contra a stack real do compose: um script Node usando
`credsAuthenticator` + `tokenAuthenticator` contra este exato endpoint se conectou, recebeu permissões de member e
recebeu uma mensagem `rt.*` ao vivo publicada pelo parser real.

**Onde:** `apps/api/src/routes/nats.ts`, `apps/web/src/lib/nats-realtime.ts`.

## 2026-11-12 — não existe sistema de sessão/usuário; `userId`/`org` são query params explícitos

**O quê:** o `GET /api/nats/connect?userId=...&org=...` lê a identidade de query params, não de uma sessão
autenticada. A nova rota `/$org/$project/live` da `apps/web` também lê o `userId` de um parâmetro de busca da URL
(padrão `"alice"`), não de uma sessão resolvida.

**Por quê:** confirmado por inspeção direta: não há integração com o Better Auth, nem middleware de sessão, nem JWT
HS256 em lugar nenhum da `apps/api` hoje -- o próprio comentário do `apps/api/src/registryAuth.ts` já diz isso para o
token bearer dele, sem relação. Este é o mesmo padrão de stub-e-documentação que toda outra fase do NATS usou para
uma peça equivalente faltando (o `StubResolver` do `services/nats-auth`, o `StubDeviceProfiles` do
`services/parser`): troque os query params por uma leitura real de sessão quando o Better Auth existir, sem mexer na
lógica de assinatura/JWKS abaixo.

**Onde:** `apps/api/src/routes/nats.ts`, `apps/web/src/routes/$org/$project/live.tsx`.

## 2026-11-12 — o `APP_URL` precisa ser igual ao emissor stub fixo no código do nats-auth, não à URL real do app

**O quê:** o serviço `api` do `infra/docker/docker-compose.yaml` define `APP_URL=https://app.zc8.test`, não o
endereço real da `apps/web`.

**Por quê:** o `NewStubResolver` do `services/nats-auth/internal/identity.go` fixa `baIssuer:
"https://app.zc8.test"` (uma constante de fixture de teste da Fase 2, correspondendo ao helper `baToken` do próprio
`grants_test.go`) e rejeita qualquer outra claim `iss` (`jwt.WithIssuer(s.baIssuer)`). Descoberto do jeito difícil:
a primeira tentativa de conexão de ponta a ponta do navegador falhou com `token has invalid claims: token has
invalid issuer` até o `APP_URL` ser definido para corresponder. Ainda não é configurável do lado do nats-auth --
valeria tornar o `baIssuer` uma variável de ambiente ali em vez de uma constante stub fixa, mas fora do escopo de só
ligar o caminho do navegador de ponta a ponta.

**Onde:** `infra/docker/docker-compose.yaml` (serviço `api`); sem mudança: `services/nats-auth/internal/identity.go`.

## 2026-11-12 — o `nats-bootstrap` também escreve uma cópia do `sentinel.creds` legível por todos

**O quê:** o `infra/docker/nats-bootstrap/entrypoint.sh` também copia o `sentinel.creds` para
`sentinel-readable.creds` (modo 0644) depois de rodar o script fixo de bootstrap; o serviço `api` do
`docker-compose.yaml` monta essa cópia, não o original.

**Por quê:** o mesmo problema de creds 0600 de root vs contêiner sem privilégios do Dockerfile do `services/parser`
(veja a entrada dele no `CHANGES.md` acima), mas o contêiner da `apps/api` roda como um usuário `bun` sem
privilégios pela convenção do próprio Dockerfile existente (diferente dos serviços Go, que foram feitos para rodar
como root especificamente por isso) -- rodar a `apps/api` como root para contornar as permissões de um arquivo não
era a troca certa para um app com uma superfície de dependências existente muito maior. As creds do sentinela não
carregam permissão nenhuma por si (§4: "sem permissão alguma"), então relaxar o modo só deste arquivo -- enquanto
todo outro arquivo `*.creds` fica `0600 root:root`, intocado -- não custa nada relevante para a segurança. O próprio
`01-bootstrap-auth.sh` (o script de referência fixo) nunca é modificado; isto é puramente um acréscimo ao wrapper
deste repositório em volta dele, como o `nats-bootstrap/entrypoint.sh` já faz para o passo de conversão do
`auth.conf`.

**Onde:** `infra/docker/nats-bootstrap/entrypoint.sh`, `infra/docker/docker-compose.yaml` (montagem de volume do
serviço `api`).

## 2026-11-13 — a tabela de dispositivos do Postgres existe; o JSON stub agora é *gerado* a partir dela; os ids são UUIDv7

**O quê:** a lacuna "sem tabela de dispositivos no Postgres" está fechada do lado do banco. O `public.devices`
agora tem `organization_id`/`team_id`/`visibility`; os segredos ficam em `public.device_credentials` (só SHA-256);
`public.nats_device_profiles` é uma view que devolve exatamente os campos que o `services/parser`
(`DEVICE_PROFILES`) e o `services/nats-auth` / `upload` (`STUB_IDENTITIES`) leem, com todo id como um token de
subject de 32 hex. O `apps/api/scripts/export-nats-stubs.ts` regenera o
`infra/nats-auth-dev/{device-profiles,identities}.json` a partir dessa view mais o `member`/`team_member` do Better
Auth, substituindo as fixtures escritas à mão (as entradas `aaaa…`/`1111…` sumiram; o `grants_test.go` escreve as
próprias fixtures e não é afetado). O Better Auth agora gera ids UUIDv7 (`Bun.randomUUIDv7()`), e o
`/api/nats/connect` assina `sub`/org como `subjectToken(...)` (sem hífens) em vez do id bruto.

**Por quê:** o §2 do PROMPT.md já exigia que `{org}`/`{team}`/`{device}` fossem UUIDv7 como 32 hex; os ids padrão do
Better Auth (32 caracteres no estilo nanoid) só *pareciam* compatíveis. Gerar os stubs mantém a stack em execução
honesta até os serviços Go consultarem o Postgres diretamente.

**Ainda em aberto:** o `services/parser/internal/devices.go` e o `services/nats-auth/internal/identity.go` ainda
leem arquivos JSON -- a troca agora é um `SELECT … FROM nats_device_profiles` (cache de 60s) atrás das interfaces
existentes. O dispositivo do device-sim foi cadastrado de novo com um id UUIDv7 novo
(`apps/api/scripts/seed-devices.ts`); o id antigo `2222…` não existe mais.

**Onde:** `apps/api/src/db/schema.ts`, `apps/api/drizzle/registry/0002_tenancy_catalog_groups.sql`,
`apps/api/scripts/{seed-devices,export-nats-stubs}.ts`, `apps/api/src/lib/auth.ts`, `apps/api/src/routes/nats.ts`,
`infra/nats-auth-dev/*.json`.

## 2026-11-13 — parser, nats-auth e upload leem identidades do Postgres

**O quê:** novo módulo `packages/go-infra/postgres` (pgx v5): `DeviceProfile` (parser), `DeviceSecret` (logins de
dispositivo do nats-auth, verificação bearer do upload) e `Membership` (JWTs de member/orgadmin do nats-auth), cada
um uma consulta por chave primária contra `public.devices`, `public.device_credentials`,
`auth.member`/`auth.team_member` da apps/api, com cache de 60s por chave (incluindo ausências) conforme o §8. Os
três serviços o usam quando `DATABASE_URL` está definido — o compose agora define — e voltam para os arquivos
antigos `DEVICE_PROFILES`/`STUB_IDENTITIES` caso contrário. O resolvedor do `nats-auth` foi dividido em lógica de
token/JWT (`TokenResolver`, comportamento inalterado) sobre uma interface `Directory` com implementações em JSON e
Postgres.

**Por quê:** fecha a lacuna "sem tabela de dispositivos no Postgres" de ponta a ponta (a tabela chegou na entrada
anterior; esta aponta os serviços para ela). O `export-nats-stubs.ts` agora só é necessário em configurações sem banco.

**Ainda em aberto:** os tokens de compartilhamento `zp1_` não têm tabela, então o diretório do Postgres nega todos;
a chave pública do Better Auth ainda é um arquivo PEM em vez do JWKS da apps/api. O `grants_test.go` força
`DATABASE_URL=` para os callouts que sobe, para continuar testando as próprias fixtures (43/43 passam depois da
refatoração).

**Onde:** `packages/go-infra/postgres/`, `services/nats-auth/{main.go,internal/identity.go,grants_test.go,Dockerfile}`,
`services/parser/{main.go,internal/devices.go,Dockerfile}`, `services/input/upload/{main.go,internal/devices.go,Dockerfile}`,
`infra/docker/docker-compose.yaml`.

## 2026-11-13 — o subject do DATA ganha `{vis}`; as saídas são configuradas pelo transporte; o adaptador HTTP exige tokens de dispositivo

**O quê:**
- O `services/parser` publica o DATA em `telemetry.data.{org}.{team}.{vis}.{device}` (era
  `…{org}.{team}.{device}`). O stream DATA já capturava `telemetry.data.>`, então sem mudança no stream; o
  `services/output/data-influxdb3` era o único consumidor do DATA.
- O `services/output/data-influxdb3` não lê mais variáveis INFLUXDB_*. Ele roda o Manager do
  `packages/go-integration` sobre as linhas `transport.services` do tipo `output.influxdb3` da apps/api: um
  adaptador por linha, cada um com o próprio cliente InfluxDB (token decifrado via `packages/go-infra/secrets`), o
  próprio consumidor durável `out-influxdb3-{service}` filtrado pelos subjects que as fontes do perfil de
  integração dele permitem (própria organização: `telemetry.data.{org}.>`; outra organização:
  `telemetry.data.{org}.*.p.>`), e `workers` goroutines (busca um lote → uma escrita → ack/nak). Os adaptadores
  reiniciam quando a linha de serviço/configuração ou os filtros deles mudam. Os pontos ganham as tags
  `org`/`team`. O consumidor compartilhado legado `out-influxdb3` é apagado ao iniciar.
- O `services/input/http` exige `Authorization: Bearer zd1_{device}_{secret}` correspondendo ao dispositivo e à
  organização da URL (conferido via `packages/go-infra/postgres`); antes aceitava entrada anônima para qualquer
  organização/dispositivo.

**Por quê:** [Registro de decisões](/docs/pt-br/engineering/decisions/) D1 (o token `{vis}` torna "só os dados
públicos de outra organização" expressável como filtro/permissão de subject) e D2 (destinos InfluxDB como serviços
de saída por inquilino). A lacuna do adaptador HTTP foi encontrada ao montar um caminho de teste de ponta a ponta.

**Verificado:** um quadro WS101 enviado por POST ao adaptador HTTP com um token emitido pelo console de
administração chegou em `iot_sensors.sensor_data` com as tags `org`/`team`; requisições anônimas e de dispositivo
errado receberam 401; editar o token do serviço no console reiniciou só aquele adaptador.

**Ainda em aberto:** o usuário NATS `outputs` ainda tem `$JS.API.>`, então a fronteira *do lado do servidor* da D1
(uma identidade NATS por serviço de saída, emitida pelo nats-auth) ainda não está no lugar -- o roteamento é
garantido pelo adaptador. `pub.{dashboard}.{widget}` sem mudança (sem efeito).

**Onde:** `services/parser/internal/publish.go`, `services/output/data-influxdb3/`, `packages/go-integration/`,
`packages/go-infra/secrets/`, `services/input/http/`, `infra/docker/docker-compose.yaml`.

## 2026-11-13 — identidades NATS por serviço (a fronteira do lado do servidor da D1)

**O quê:** todo serviço de transporte tem a própria identidade NATS (`transport.service_credentials`, emitida pela
apps/api junto com o serviço, trocável pelo console de administração). Token `zs1_{service}_{secret}`; o
services/nats-auth o confere via `packages/go-infra/postgres` (`ServiceIdentity`, cache de 60s) e emite um JWT de
usuário com permissões **explícitas** (`internal.ServicePermissions`): por organização de origem concedida, um único
consumidor durável `out-{service}-{org}` que só pode ser criado com o filtro daquela organização — própria
organização `telemetry.data.{org}.>`, outra organização `telemetry.data.{org}.*.p.>` — mais INFO/MSG.NEXT/ACK nesse
consumidor e um prefixo de inbox privado `_INBOX_{service}`. Os adaptadores do `services/output/data-influxdb3` se
conectam com as creds do sentinela + o token deles e criam um consumidor com um único `FilterSubject` por concessão
(o NATS põe o filtro no subject do CREATE, então o servidor o confere). A cada início, cada adaptador roda um
**canário**: criar um consumidor em `telemetry.data.>` precisa ser recusado, senão ele se recusa a rodar.

**Por que a chave de assinatura simples:** as quatro chaves de papel com escopo levam templates fixos e não
conseguem expressar subjects por serviço. Esses JWTs precisam ser assinados pela chave de assinatura simples da
conta APP, que o `01-bootstrap-auth.sh` (fixo, nunca modificado) cria mas não exporta. O
`infra/docker/nats-bootstrap/entrypoint.sh` agora a exporta para `out/sk-service.nk` (0600; também em volumes já
inicializados); o nats-auth a lê como `SK_SERVICE` (opcional — sem ela todo login `zs1_` é negado). Essa chave pode
assinar qualquer permissão da conta APP, então ela é exatamente tão sensível quanto as creds de serviço existentes —
só o nats-auth a monta.

**Verificado:** o nats-auth registra `grant service svc:…`; a tentativa do canário foi recusada pelo servidor
("Permissions Violation for Publish to $JS.API.CONSUMER.CREATE.DATA.out-…-canary.telemetry.data.>"); um quadro
WS101 ainda chegou ao InfluxDB (busca/ack funcionam com o JWT restrito); `grants_test.go` 43/43.

**Limite conhecido:** o nats-auth guarda em cache as concessões de um serviço por 60s, então logo depois de uma nova
fonte de outra organização ser acrescentada, o novo consumidor do adaptador reiniciado pode ser recusado uma vez; o
manager tenta de novo no próximo ciclo de 30s.

**Onde:** `apps/api/src/db/transport/schema.ts`, `apps/api/src/transport/credentials.ts`,
`apps/api/src/routes/admin-integrations.ts`, `packages/go-infra/postgres`, `services/nats-auth/`,
`packages/go-integration/{routes,identity}.go`, `services/output/data-influxdb3/`,
`infra/docker/nats-bootstrap/entrypoint.sh`, `infra/docker/docker-compose.yaml`.

## 2026-11-13 — derivação do pipeline MQTT para execução paralela; o parser respeita o provider do quadro

**O quê:** o `services/input/mqtt` pode publicar todo quadro decodificado, bruto, no JetStream `ingest.{org}.{device}`
(`NATS_INGEST=true`, como o usuário `adapters`) junto com a escrita direta no InfluxDB, que não muda; o
Nats-Msg-Id é derivado do quadro (dispositivo, porta, timestamp, conteúdo), então as reentregas do MQTT são
deduplicadas. O cliente de registro dele agora lê o `organization_id` de cada dispositivo. O `services/parser` usa o
`provider` do envelope quando definido (para os pontos migrados manterem as tags `chirpstackv4`/`everynet`/`custom`)
e decodifica quadros `provider: custom` como JSON via `registry.ParseCustom` (dispositivos MQTT diretos como o
KS3000 WiFi).

**Por quê:** [Registro de decisões](/docs/pt-br/engineering/decisions/) D5 — os sensores do campus precisam passar
para o NATS sem lacuna; a execução paralela mais o `apps/api/scripts/compare-pipelines.ts` são a evidência para
desligar a escrita direta.

**Efeito colateral:** os envelopes do adaptador HTTP dizem `provider: http`, então os pontos dele agora levam a tag
`provider=http` em vez do provider do perfil do dispositivo.

**Onde:** `services/input/mqtt/internal/{ingest,registry,decode}.go`, `services/input/mqtt/cmd/mqtt/main.go`,
`services/input/mqtt/Dockerfile`, `services/parser/internal/{decode,consumer}.go`,
`infra/docker/docker-compose.yaml` (desligado por padrão).

## 2026-11-13 — o nats-auth confere os JWTs de member pelo JWKS da apps/api; endpoint de GAPS do dispositivo

**O quê:**
- A apps/api assina os JWTs NATS do navegador com um cabeçalho `kid` = a impressão digital RFC 7638 da chave Ed25519
  dela, e o `/api/.well-known/jwks.json` publica essa chave sob o mesmo kid (503 em JSON quando a chave não está
  configurada, em vez de travar). O services/nats-auth escolhe a chave de verificação pelo kid a partir de
  `BETTER_AUTH_JWKS_URL` (cache de 10 min, kid desconhecido -> no máximo uma nova busca a cada 30s, só Ed25519),
  voltando ao PEM `BETTER_AUTH_PUBKEY` quando a API está inalcançável; o emissor é `BETTER_AUTH_ISSUER` (o padrão
  ainda é o stub histórico `https://app.zc8.test`). Troca de chave = publicar as duas chaves no JWKS, trocar a
  assinatura — sem novo deploy do nats-auth.
- O `GET /api/devices/:device/gaps` devolve o KV GAPS `{org}.{device}` (a apps/api se conecta ao NATS como o usuário
  `api`: `NATS_URL`, `NATS_API_CREDS`). Autenticação: o próprio token `zd1_` do dispositivo, ou um usuário do app de
  registro da organização dona. O `tools/device-sim --upload --gaps-url …` agora preenche o que a API informa como
  faltando em vez de confiar na própria lista local de descartes (fecha a lacuna notada para o §7).
- O `infra/docker/nats-bootstrap/entrypoint.sh` escreve o `out/api-bun.creds` (dono uid 1000, 0400) para o contêiner
  sem privilégios da api — não legível por todos como a cópia do sentinela, já que o usuário api carrega permissões
  reais.

**Verificado:** `grants_test.go` 43/43 depois da refatoração do resolvedor; teste unitário de seleção/troca por kid
do JWKS; o endpoint de GAPS leu o KV pelo NATS a partir do contêiner da api (token do dispositivo 200, anônimo 401,
segredo errado / outro dispositivo 404).

**Onde:** `apps/api/src/routes/{nats,devices}.ts`, `apps/api/src/lib/nats.ts`,
`services/nats-auth/{main.go,internal/jwks.go,internal/identity.go}`, `tools/device-sim/main.go`,
`infra/docker/nats-bootstrap/entrypoint.sh`, `infra/docker/docker-compose.yaml`.

## 2026-11-13 — tokens de compartilhamento `zp1_` a partir do Postgres; distribuição `pub.{dashboard}.{widget}` no parser

**O quê:**
- `dashboard_shares` (esquema `dashboards` da apps/api): sha256 de um token de 48 hex, validade opcional,
  revogação. Admins da organização criam/listam/revogam links no app displays; criar um torna o dashboard
  `public`. O token bruto é mostrado uma vez (`/s/{token}`).
- O `PostgresDirectory.Share` do nats-auth resolve `zp1_{token}` via `packages/go-infra/postgres`
  (`Directory.Share`, cache de 60s como as outras identidades) — válido só enquanto o compartilhamento não estiver
  revogado/expirado e o dashboard continuar público. Substitui o stub que sempre negava.
- O `services/parser` distribui todo ponto decodificado (que não seja backfill) para `pub.{dashboard}.{widget}` em
  cada widget de série de dashboard público ligado ao sensor type daquele dispositivo (`Directory.PublicBindings`,
  uma consulta jsonb lateral sobre as especificações de dashboard, em cache). O heartbeat registra a contagem publicada.
- O `GET /api/shares/:token[/series|/cipa/:system/painel|/nats]` serve o visualizador público (`/s/$token` da
  apps/web): especificação, séries e painel da CIPA só para o que a especificação contém; o `/nats` entrega as creds
  do sentinela + o token `zp1_` para o navegador assinar `pub.{dashboard}.>`.

**Verificado:** o parser registrou `public dashboard points published: 2 (+2)` com o device-sim; `TestShareToken`
(válido + revogado); especificação do compartilhamento 200, widget fora do intervalo 404, sistema da CIPA fora da
especificação 404, token errado 404, revogar → 404.

**Onde:** `apps/api/src/{db/dashboards/schema.ts,displays/{shares,series}.ts,routes/{shares,admin-displays}.ts}`,
`packages/go-infra/postgres/directory.go`, `services/nats-auth/internal/identity.go`,
`services/parser/{main.go,internal/publish.go}`, `apps/web/src/{routes/s.$token.tsx,lib/shares.ts,features/displays/{DashboardView,DisplaysAdmin}.tsx}`.

## 2026-11-13 — D18: subject do DATA `telemetry.data.*` → `data.*`

**O quê:** o subject dos dados decodificados agora é `data.{org}.{team}.{vis}.{device}`, para todo prefixo de
subject ter um token. Esta é a primeira edição nos scripts de referência (`03-streams.sh`: subjects do DATA
`data.>`; `01-bootstrap-auth.sh`: o usuário parser publica `data.>` em vez de `telemetry.>`), feita com uma decisão
explícita ([Registro de decisões](/docs/pt-br/engineering/decisions/) D18). Código: subject de publicação do parser,
filtros de concessão do `packages/go-integration`, filtros de consumidor do `ServicePermissions` do nats-auth (+
teste), o canário de fronteira do data-influxdb3, docs do go-proto.

**Migração de uma stack existente** (as duas idempotentes, rodam em todo `compose up`):
o `infra/docker/nats-init/entrypoint.sh` edita os subjects do stream DATA quando ainda dizem `telemetry.data.`
(comparado pelo prefixo — o `nats … --json` escapa o `>` como `>`); o `infra/docker/nats-bootstrap/entrypoint.sh`
emite de novo o usuário parser com `data.>` e reescreve o `parser.creds` (os JWTs de usuário só existem em arquivos
de creds; reinicie os parsers). Mensagens antigas mantêm os subjects delas e expiram com o limite de 72h do DATA.

**Verificado:** as duas migrações foram aplicadas uma vez e não fizeram nada ao rodar de novo; 3 quadros pelo
adaptador HTTP chegaram em `data.{org}.{team}.t.{device}`; o consumidor de saída por organização (filtro
`data.{org}.>`) confirmou todos (0 pendentes); o canário de identidade de serviço em `data.>` continua recusado;
`go test` do internal do nats-auth passa.

**Onde:** `infra/nats/reference/{01-bootstrap-auth,03-streams}.sh`, `infra/docker/{nats-init,nats-bootstrap}/entrypoint.sh`,
`services/parser/internal/publish.go`, `packages/go-integration/{routes,routes_db_test}.go`,
`services/nats-auth/internal/identity{,_test}.go`, `services/output/data-influxdb3/internal/adapter.go`,
`packages/go-proto/envelopes.go`.

## D34 — agentes de display (2026-11-16)

**O quê:** novo papel do callout `display` (token `zk1_{display}_{secret}`, o token que uma TV pareada já tem) com
permissões explícitas por display assinadas pela SK_SERVICE: pub `dsp.{org}.{display}.hb|evt`,
`dspapi.{org}.{display}.>`; sub `dcmd.{org}.{display}`, `dsp.{org}.{display}.state`, `_INBOX_dsp{display}.>`; uma
resposta por request recebido. O usuário `api` ganha pub `dcmd.>,dsp.*.*.state` e sub
`dsp.*.*.hb,dsp.*.*.evt,dspapi.>`.
**Por quê:** recarregar remotamente / ligar e desligar a tela / capturas de tela / saúde das TVs sem um novo
transporte (DECISIONS.md D34). O `01-bootstrap-auth.sh` continua fixo: volumes existentes e novos recebem a mudança
do usuário api pelo `migrate_api_d34` no `infra/docker/nats-bootstrap/entrypoint.sh` (emite de novo o api.creds;
reinicie a apps/api). Para um operador com Helm/k8s: `nsc edit user --account APP --name api --allow-pub
'dcmd.>,dsp.*.*.state' --allow-sub 'dsp.*.*.hb,dsp.*.*.evt,dspapi.>'`, gere de novo o api.creds.
**Onde:** `services/nats-auth/{main.go,internal/identity{,_test}.go}`, `packages/go-infra/postgres/directory.go`
(`DisplaySecret`), `apps/api/src/displays/agent.ts`, `tools/kiozc-agent`.

## D33 — o dispatcher registra os resultados (2026-11-16)

**O quê:** com `DATABASE_URL`, o `services/dispatcher` atualiza o `public.commands` (acked / failed / attempts) a
partir de cada CommandAck. **Por quê:** a API nunca sabia se um dispositivo NATS tinha executado um comando.
**Onde:** `services/dispatcher/{main.go,internal/dispatch.go}`.


## D46 — o KV LAST funde por sensor type; a apps/api lê o LAST e o DATA (2026-11-19)

**O quê:** (1) o parser não substitui mais a entrada LAST de um dispositivo pela mensagem mais nova: ele funde por
sensor type, com a leitura mais nova vencendo (`proto.LastState.Merge`), e o estado ganha `times` (sensor type →
hora da leitura; ausente em entradas antigas, cujos registros contam como de `timestamp`). (2) a apps/api mantém um
espelho em memória do LAST para os dispositivos sobre os quais é perguntada (direct get na primeira vez, depois um
watch sobre essas chaves) e serve o `latestValues` a partir dele, lendo o InfluxDB só para dispositivos que o LAST
não tem ou tem desatualizados. (3) o líder de jobs da apps/api roda um **consumidor ordenado no DATA** filtrado
pelos medidores agregados (`data.{org}.*.*.{device}`) para recalcular as agregações diárias de dias que receberam
leituras atrasadas ou de backfill. (4) os Centers de Energia/Água da apps/web assinam os mesmos subjects `rt.*` do
mapa de sensores e buscam de novo a parte ao vivo quando um dos medidores deles informa (limitado a 15 s).
**Por quê:** um Kron KS3000 via LoRa envia um conjunto selecionado de medidas por uplink, então um LAST que
substituía na escrita perdia todo tipo que o uplink mais novo não trazia; os cards ao vivo eram uma leitura de 6
horas no InfluxDB por minuto; dados atrasados esperavam uma reverificação noturna fixa (DECISIONS.md D46).
**Permissões:** nenhuma mudou -- o consumidor ordenado não precisa de acks, e o usuário api já tem `$JS.API.>` e
`_INBOX.>`; os navegadores usam as concessões member/orgadmin existentes.
**Ainda sem efeito na produção:** os medidores do IMT ainda contornam o NATS (troca da D5 pendente); até lá o
LAST/DATA não têm nada para eles e tudo volta para o InfluxDB como antes.
**Onde:** `packages/go-proto/{envelopes,last,last_test}.go`, `services/parser/internal/kv.go`,
`apps/api/src/live/last.ts`, `apps/api/src/energy/overview.ts` (`latestValues`), `apps/api/src/rollups/late.ts`,
`apps/web/src/lib/live-pulse.ts`.

## D46 (cont.) — o services/input/lns publica os uplinks do ChirpStack direto no NATS (2026-11-19)

**O quê:** `LNS_FORWARD=nats` faz o `services/input/lns` publicar o uplink de cada dispositivo cadastrado (bytes do
conteúdo, fPort, hora, provider `chirpstackv4`) no JetStream `ingest.{org}.{device}` como o usuário `adapters`, com
o mesmo esquema de Nats-Msg-Id da derivação MQTT -- em vez de republicar o evento bruto no broker de infraestrutura
(`mqtt`, ainda o padrão quando `INFRA_CONFIG_FILE` está definido). O compose local o roda assim contra o network
server real (networkserver2), sem sessão do lado do broker e com `INFRA_CONFIG_FILE` vazio, então uma stack local só
*escuta* o ChirpStack e nunca duplica uplinks na produção. O `nats-bootstrap` escreve o `out/adapters-lns.creds`
(uid 10001, 0400) para a imagem do lns, o mesmo padrão do `api-bun.creds`.
**Verificado em 2026-11-19 (compose local, uplinks reais):** lns `up=15 forwarded=7` no primeiro minuto,
`[ingest] published=7 failed=0`; o parser os decodificou; o KV LAST tinha 7 dispositivos do IMT atualizados, todos
com `times` por tipo (energia, água, clima); o serviço de saída do IMT escreveu o caminho NATS no banco local
separado `iot_sensors_nats` (regra da D5); a apps/api serviu o `latestValues` a partir do espelho do LAST e a página
de Energia buscou de novo a parte ao vivo nos envios `rt.*`.
**Onde:** `services/input/lns/{cmd/lns/main.go,internal/{runner,ingest,ingest_test}.go,Dockerfile}`,
`infra/docker/{docker-compose.yaml,nats-bootstrap/entrypoint.sh}`.

## D48 — barramento de réplicas, instalações de um nó, chave de navegador por instalação (2026-11-19)

**O quê:** (1) o usuário `api` ganha pub/sub `api.>` -- as réplicas da apps/api compartilham o estado ao vivo por
ele (`apps/api/src/lib/bus.ts`); o `01-bootstrap-auth.sh` o concede em instalações novas, o `migrate_api_d48` em
volumes existentes (emite de novo o api.creds; reinicie a apps/api). Bootstraps novos agora também rodam o
`migrate_api_d36` (antes só rodavam o d34). (2) o `03-streams.sh` aceita `STREAM_REPLICAS` (padrão 3); o
`infra/nats/nats-single.conf` é o nats.conf sem o cluster -- a instalação de um nó (`deploy/node`) roda os streams
com 1 réplica. (3) o nats-bootstrap gera o `out/browser-signing.pem` (Ed25519, uid 1000) uma vez por instalação: a
apps/api assina com ele os JWTs NATS dos navegadores e o nats-auth os confere pelo JWKS da API -- as instalações não
dependem mais da fixture de desenvolvimento commitada. (4) o emissor do JWT do NATS é o endereço público da
plataforma (`PUBLIC_URL`) dos dois lados (`NATS_JWT_ISSUER` da apps/api, `BETTER_AUTH_ISSUER` do nats-auth), não mais
o stub `https://app.zc8.test`. (5) o `services/output/push` (webhooks + saídas MQTT) se conecta como a própria
identidade de cada serviço de saída, exatamente como o data-influxdb3 -- sem permissões novas.
**Onde:** `infra/nats/reference/{01-bootstrap-auth,03-streams}.sh`, `infra/docker/nats-bootstrap/`,
`infra/nats/nats-single.conf`, `apps/api/src/{lib/bus.ts,weblab/hub.ts,routes/nats.ts}`, `services/output/push`,
`deploy/node/compose.yaml`.

## D71 — a apps/api repassa ao INGEST as leituras de câmeras dos gateways de vídeo (2026-12-02)

**O quê:** o usuário `api` ganha publicação em `ingest.>`. O agente de um gateway de vídeo
(services/zctv-agent) roda na rede das câmeras só com um token HTTPS de gateway, sem identidade NATS; ele
confere a cada minuto cada câmera/gravador que leva (resposta RTSP) e repassa os eventos do próprio
dispositivo, enviando-os para `POST /api/tv/agent/readings`. A apps/api só aceita dispositivos que
aquele gateway observa e publica cada um em `ingest.{org}.{device}` (JetStream, `Nats-Msg-Id` = dispositivo +
hash do horário e do conteúdo, provider `video`); o parser o decodifica com o decodificador do modelo
(`packages/go-parse/devices/intelbras`: `reachable`, `video_motion`, `video_blind`). Dar a cada agente de
gateway uma identidade NATS era a alternativa: mais um tipo de credencial por gateway, NATS de saída a
partir das redes dos campi e concessões no auth callout -- para cerca de uma mensagem por câmera por
minuto. O `01-bootstrap-auth.sh` a concede em instalações novas, o `migrate_api_d71` em volumes existentes
(reemite o api.creds; reinicie a apps/api). Um NATS no Kubernetes montado pelo runbook precisa da mesma
edição: `nsc edit user --account APP --name api --allow-pub 'ingest.>'`, e então as creds da api
reemitidas no Secret da API.
**Verificado em 2026-12-02 (compose local, uma Intelbras VIP-1130-B real):** a conferência do agente chegou
ao parser pela apps/api (`zc8_parser_records_total{model="vip1130"}` subindo uma vez por minuto), sem erros
de escrita no serviço de saída.
**Onde:** `infra/nats/reference/01-bootstrap-auth.sh`, `infra/docker/nats-bootstrap/entrypoint.sh`,
`apps/api/src/{media/readings.ts,media/gateways.ts,routes/media.ts}`, `services/zctv-agent/watch.go`,
`packages/go-parse/devices/intelbras`.

## D74 — zctv-agent (gateways de vídeo) no NATS (2026-12-03)

**O quê:** o agente do gateway (services/media-agent, renomeado **zctv-agent**; o player de TV antes chamado
zctv-agent agora é o **kiozc-agent**) ganha uma identidade NATS, revendo a escolha da D71 de "sem identidade
NATS" agora que ele precisa de mais que leituras: heartbeat/presença, envio de configuração e comandos --
sobretudo ler e encontrar câmeras *na própria rede do agente* (a API normalmente não alcança as câmeras do
campus a partir do Kubernetes). O services/nats-auth resolve o token de gateway existente
`ztv1_{gw}_{secret}` (media.gateways.token_hash, `enabled`) para o papel `zctv`, assinado com a chave simples
da conta APP como os displays, com permissões explícitas: publica `zctv.{gw}.hb`, `zctv.{gw}.rd`,
`zctvapi.{gw}.>`; assina `zcmd.{gw}`, `zctv.{gw}.config`, `_INBOX_zctv{gw}.>`; uma resposta por requisição;
JWT de 1 h (a sessão de um token rotacionado ou desativado termina em até uma hora). O usuário `api` ganha
publicar `zcmd.>,zctv.*.config` e assinar `zctv.*.hb,zctv.*.rd,zctvapi.>` (`01-bootstrap-auth.sh` em
instalações novas, `migrate_api_d74` em volumes existentes -- reemite o api.creds, reinicie a apps/api).
Sem mudança de streams: tudo NATS core; as leituras continuam entrando no JetStream pela apps/api
(`ingest.>`, D71). Os endpoints HTTPS de sync/leituras continuam como fallback do agente.
**Pendente (Kubernetes, junto com o da D71):** um NATS de Kubernetes montado pelo runbook precisa de
`nsc edit user --account APP --name api --allow-pub 'zcmd.>,zctv.*.config' --allow-sub 'zctv.*.hb,zctv.*.rd,zctvapi.>'`
(mais o `--allow-pub 'ingest.>'` da D71), depois as creds da api reemitidas no Secret da API; e a imagem do
nats-auth reconstruída.
**Verificado em 2026-12-03 (compose local):** o nats-auth concedeu `zctv:{gw}`; a configuração chegou pelo
NATS; o heartbeat marcou `agent_state = online`; `status`, `probe` (uma Intelbras VIP-1230-D-G3 real, lida
pelo agente, senha errada informada como `auth`) e `discover` responderam; as leituras das câmeras
continuaram chegando ao parser por `zctv.{gw}.rd`.
**Onde:** `services/nats-auth/internal/identity.go` (`RoleZctv`, `ZctvPermissions`, `TestResolveZctv`),
`services/nats-auth/main.go`, `packages/go-infra/postgres/directory.go` (`VideoGatewaySecret`),
`infra/nats/reference/01-bootstrap-auth.sh`, `infra/docker/nats-bootstrap/entrypoint.sh`,
`apps/api/src/media/agent.ts`, `services/zctv-agent/{nats.go,probe.go,discover.go}`.

## D75 — novos prefixos de token e nomes de tabela no nats-auth (2026-12-03)

**O quê:** o services/nats-auth também resolve `zk1_` (players do quiosque, era `zk1_`) e `ztv1_` (zctv-agents,
era `ztv1_`) para os mesmos papéis (`display`, `zctv`); os prefixos antigos continuam valendo. As consultas
ao Postgres leem as tabelas renomeadas: `kiosk.players`, `kiosk.dashboards`, `kiosk.dashboard_shares`,
`tv.agents`. Sem mudança de permissões ou subjects.
**Onde:** `services/nats-auth/internal/identity.go` (`TestNewTokenPrefixes`), `packages/go-infra/postgres/directory.go`.

## D84 — sites gerenciados: login do zc-agent, subjects do site, repasse de dados (2026-12-07)

**O quê:** o zc-agent de um site gerenciado ganha uma identidade NATS. Ele conecta com o sentinela sem permissões
e o token `zst1_{NKey pública}_{sua assinatura do nonce desta conexão}`; o services/nats-auth confere a assinatura
contra o `client_info.nonce` do pedido de autenticação, acha o site em `sites.sites.public_key` (sem cache: um site
desativado não entra de novo na hora) e concede o papel `site`, assinado com a chave simples do APP, permissões
explícitas: publicar `site.{id}.hb`, `site.{id}.evt`, `siteapi.{id}.>`, `data.{org}.>` (o repasse); assinar
`scmd.{id}`, `site.{id}.cfg`, `_INBOX_site{id}.>`; uma resposta por pedido; JWT de 10 minutos. O usuário `api`
ganha publicar `scmd.>,site.*.cfg` e assinar `site.*.hb,site.*.evt,siteapi.>` (`01-bootstrap-auth.sh` em
instalações novas, `migrate_api_d84` em volumes existentes -- reemite o api.creds, reinicie o apps/api). Diferença
do desenho da D84: sem leaf nodes nem sourcing do JetStream -- o próprio agente repassa o stream DATA do site
(consumidor durável `zc-agent-uplink` no site, confirmado só depois do PubAck do JetStream do SaaS, `Nats-Msg-Id`
mantido), então os servidores e streams NATS do SaaS não mudam.
**Kubernetes:** runbook [NATS: agentes e sites](/docs/pt-br/production/kubernetes/nats-agents-sites/) (com as permissões
da D71 e da D74), as credenciais da api reemitidas no `zc8-nats-keys` e a imagem do nats-auth da versão.
**Verificado em 07/12/2026 (Compose local, um site substituto nesta máquina):** cadastro; o nats-auth concedeu
`site:{id}`; o heartbeat pôs o site online; um registro publicado no site foi repassado e confirmado pelo stream
DATA do SaaS; comandos na fila (status, logs, restart) entregues e respondidos; uma versão assinada aplicada de
ponta a ponta e uma quebrada revertida.
**Onde:** `services/nats-auth/internal/identity.go` (`RoleSite`, `SitePermissions`, `ResolveSite`, `TestResolveSite`),
`services/nats-auth/main.go`, `packages/go-infra/postgres/directory.go` (`SiteByKey`),
`infra/nats/reference/01-bootstrap-auth.sh`, `infra/docker/nats-bootstrap/entrypoint.sh`,
`apps/api/src/sites/agent.ts`, `services/zc-agent/{main.go,relay.go}`.

## D85 — pipelines legados apagados (07/12/2026)

**O quê:** o gravador direto MQTT → InfluxDB (`services/input/mqtt`, com a derivação da D5) e o pipeline CAN do ZC2X
(`services/input/nats`, `services/output/influxdb3`) foram apagados; o `services/input/lns` encaminha os uplinks só para
o JetStream `ingest.{org}.{device}` (`LNS_FORWARD` tem `nats` como padrão; o modo de encaminhar por MQTT saiu). Nenhum
subject, stream ou permissão muda: as entradas acima que citam esses serviços são histórico.
**Em aberto:** a visão CAN ao vivo da web e a Corrida leem `zc2x.js.telemetry.>` / o banco `zc2x`, que nada alimenta agora.
**Onde:** `go.work`, `infra/docker/docker-compose.yaml`, `services/input/lns/cmd/lns/main.go`, `.github/workflows/ci.yaml`.

## D89 — o gravador do lake; canais Modbus resolvidos pelo parser (08/12/2026)

**O quê:** `services/output/lake` é mais uma saída do `DATA`: consumidor durável `out-lake`, filtro `data.>`, usuário
`outputs` (nenhuma mudança de permissão). Desde o D85, o parser publicava leituras Modbus (UC100/UC300) com
`sensor_type` vazio: a busca canal → sensor ficava no gravador MQTT apagado. Agora o parser resolve o canal pelo
registro (`device_buses` + `modbus_channels` → o tipo e o id do sensor, no perfil do dispositivo, cache de 60 s) e
descarta o que não consegue nomear (`zc8_parser_unresolved_channels_total{kind=modbus|io}`). Os canais de IO do UC300
ainda não têm mapeamento no registro e são descartados. A manutenção do lake apaga linhas com `sensor_type` vazio.
**Onde:** `packages/go-infra/postgres/directory.go`, `services/parser/internal/decode.go`, `services/output/lake`.

## D95 — repasse exato do site; um site pode ler os próprios dados por direct get (2026-12-09)

**O quê:** o repasse do zc-agent (D84) dependia da janela de duplicatas do stream DATA do SaaS (30 s) para descartar
reenvios. Um registro que o SaaS gravou mas cuja confirmação se perdeu, ou um deixado sem confirmação no site por uma
queda do agente, voltava depois dessa janela e era gravado duas vezes (o lake não deduplica por registro; o InfluxDB
sobrescreve). Registros que falhavam também recebiam nak e eram ultrapassados pelos mais novos. Agora: ordem estrita
(repetição no lugar; ao iniciar, o consumidor `zc-agent-uplink` é apagado e recriado a partir do seu ack floor, e tudo
até a antiga sequência entregue conta como talvez enviado), cabeçalhos `Zc8-Site-Stream` (a hora de criação do stream
do site) e `Zc8-Site-Seq`, e um registro talvez enviado é conferido com um direct get da última mensagem do SaaS no
assunto daquele dispositivo. **Mudança de permissão:** `SitePermissions` acrescenta publicar em
`$JS.API.DIRECT.GET.DATA.data.{org}.>` -- um site lê de volta só os assuntos da própria organização. O gravador do
lake já era seguro contra as próprias reentregas (`zc8.data-seq` na tabela).
**Onde:** `services/zc-agent/relay.go` (+ `relay_test.go`: `TestRelayResendIsExact` contra dois servidores
descartáveis; sem a conferência dá 24 de 20 registros), `services/nats-auth/internal/identity.go`.

## D97 — pontos ao vivo para players de quiosque pareados (2026-12-09)

**O quê:** só os links de compartilhamento (`zp1_`) recebiam pontos ao vivo dos painéis; as páginas de um player
pareado (`/d/{tela}`) recarregavam a cada minuto. Agora o fan-out `pub.{painel}.{widget}` do parser também cobre os
painéis que os players pareados mostram (os das próprias telas e os das playlists), e o login `zk1_` de um player
recebe `sub pub.{painel}.>` exatamente para esses (lidos no login; a página reconecta quando o que mostra muda). A
página do navegador entra com as credenciais sentinela e o próprio token `zk1_` (`GET /api/kiosk/me/live` dá as
credenciais, o endereço do NATS e o mapa de sensores).
**Mudança de permissão:** `KioskPermissions(org, display, dashboards...)`; uma consulta que falha não concede `pub.*`.
**Onde:** `packages/go-infra/postgres/directory.go` (`PlayerDashboards`, `PublicBindings`),
`services/nats-auth/internal/identity.go`, `apps/api/src/routes/kiosk.ts`, `apps/web/src/lib/kiosk.ts`, `PlayerPage.tsx`.

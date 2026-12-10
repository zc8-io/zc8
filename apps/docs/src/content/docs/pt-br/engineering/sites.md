---
title: "Sites, frota e atualizações"
description: Como o SaaS do zc8 gerencia instalações locais do zc8 (sites) e todos os agentes — cadastro, ligações NATS, segurança, monitoramento, atualizações automáticas assinadas, compatibilidade entre versões e ligações entre plataformas (D84, proposta).
---

**Situação: D84 construída (07/12/2026).** A seção 11 lista o que está construído e onde difere do desenho abaixo.

Ela descreve como o SaaS do zc8 gerencia
instalações locais do zc8 e todos os agentes: o que roda onde, como conversam, como isso é protegido, como é
visto e como o software chega a tudo isso com segurança.

## 1. Os termos

| Termo | O que é | Exemplo |
| --- | --- | --- |
| **Plataforma** | Uma instalação completa do zc8, com sua própria API, NATS e bancos. | O SaaS; a instalação própria de uma fábrica |
| **Site** | Uma plataforma gerenciada por outra, em geral uma instalação local (`deploy/node` numa VM ou Pi) que precisa continuar funcionando sem internet. | Uma fábrica com bancadas de teste, a VM de pista de uma equipe de competição, um laboratório do WebLab |
| **Agente** | Nosso software num host que a organização controla, conectando-se para fora e fazendo um trabalho. Tem um token ou chave, heartbeat, versão, logs, comandos e atualizações. | `zctv-agent`, `kiozc-agent`, `pc-agent`, `influxzc-agent`, o agente do site **`zc-agent`** |
| **Dispositivo** | Algo que produz dados sobre o mundo. Fica em Dispositivos. | Um sensor, uma câmera, um carregador |

## 2. Todo site tem um agente

Sim. Cada site roda o **agente do site, `zc-agent`**. Ele é o supervisor do site e sua única ligação com o SaaS. O
nome genérico é proposital: ele fica na raiz do site, e os outros agentes são os especialistas (`zctv-agent`,
`kiozc-agent`, `influxzc-agent`).

- **O que ele faz:**

  - **Cadastro:** uma vez, com um código de uso único gerado pelo SaaS.
  - **Heartbeat** com os sinais vitais do site: versões dos componentes, CPU, memória e disco, tamanho do InfluxDB, os dados ainda não enviados, backups e seu próprio resumo de SRE.
  - **Aplicar atualizações** a todos os componentes do site (seus contêineres e seus agentes) e **voltar atrás** se o site não subir saudável.
  - **Levar comandos** do SaaS (ressincronizar, reiniciar, coletar logs, fazer backup) e responder.

Os agentes do próprio site (seus players de quiosque, agentes de TV e PCs de laboratório) se conectam ao NATS
**do site**, não ao SaaS. O SaaS os vê **através do site**, então na lista de Agentes cada um aparece "via site X".
Assim a frota fica hierárquica: SaaS → sites → seus agentes → seus dispositivos.

## 3. NATS entre plataformas, não gRPC

| Necessidade | NATS (escolhido) | gRPC |
| --- | --- | --- |
| **Só saída, a partir de um site atrás de NAT** | **Leaf node:** o site disca para fora por TLS, sem porta aberta | Um stream longo por serviço, mais lógica própria de reconexão |
| **Dados com operação offline** | **Sourcing do JetStream:** o SaaS puxa o stream DATA do site; offline, os dados ficam no site e depois sobem em ordem, sem lacunas, sem duplicatas (`Nats-Msg-Id`) | Precisa de fila, confirmação e reenvio próprios |
| **Comandos e respostas** | Request/reply, já usado em todos os comandos de agentes | Possível, mas um segundo mecanismo |
| **Permissões** | As permissões por assunto e o auth callout que o zc8 já tem | Uma nova camada de autorização |
| **Arquivos grandes** (imagens, backups, arquivos Parquet) | Não para isso | Também não é o ideal: **HTTPS** para o armazenamento de objetos com URLs pré-assinadas de curta duração, e imagens do registro de contêineres pelo digest |

Então: **NATS para mensagens, dados e comandos; HTTPS para arquivos.** Nenhum protocolo novo para proteger e operar.

## 4. Segurança: só um JWT não basta

Um token de portador pode ser copiado. Cada ligação usa uma chave que nunca sai do seu host, credenciais de curta
duração, permissões estreitas e software verificado.

1. **Cadastro:** um admin cria o site no SaaS e recebe um código de uso único (validade curta, uso único).
2. **A chave fica local:** o agente do site gera seu próprio par de chaves Ed25519 (uma NKey do NATS) e envia só a chave pública junto com o código.
3. **Credenciais:** o SaaS emite um **JWT de usuário NATS** para essa chave pública, assinado pela chave de assinatura da conta do SaaS.
   - Ele é **restrito**: publica só nos assuntos do próprio site e assina só os próprios comandos e configurações.
   - Ele **expira** (por exemplo, 30 dias) e é renovado pela própria ligação antes disso.
   - O servidor NATS confere, a cada conexão, que o cliente assina um desafio com a chave privada. Um JWT roubado sem a chave não serve para nada.
4. **Transporte:** a ligação leaf node usa TLS. O site confere o certificado do SaaS (CA fixada) e o SaaS confere o site pela assinatura da NKey.
5. **Revogação:** desativar um site na interface revoga o JWT e o desconecta na hora.
6. **Dados:** cada mensagem leva o seu site; um site não publica como outro nem lê dados de outro.
7. **Software:** as atualizações são assinadas (seção 6). Um site ou agente não roda nada que não esteja assinado pela chave de release.
8. **Auditoria:** cada comando, mudança de configuração e atualização fica registrado: quem, quando, o quê, resultado.

Os agentes dentro de um site mantêm os tokens de hoje (`zk1_`, `ztv1_`, `zpc1_`) junto ao NATS **do site**. O mesmo
esquema por chave pode substituir esses tokens depois, sem mudar como o SaaS os vê.

## 5. Ver tudo: frota, estatísticas e SRE

**Console da plataforma › Sites**, e **Administração › Sites** para organizações no plano Enterprise, que são donas dos
próprios sites e os gerenciam (recurso de plano `sites`). Os sites das demais são criados e gerenciados pelos admins da plataforma.

| Visão | O que mostra |
| --- | --- |
| **Lista** | Online ou offline, último contato, versão de cada componente (e a diferença para a versão atribuída), dados ainda não enviados, disco, alertas |
| **Página de um site** | Seu próprio SRE (o site roda as verificações localmente e manda um resumo; detalhes sob demanda), seus agentes e dispositivos, seus bancos InfluxDB e rotas de armazenamento, backups, histórico de atualizações, logs sob demanda |
| **A frota toda** | Versões em todos os sites e agentes, atualizações em andamento, sites que precisam de atenção |

Os alertas ganham os modos `site_offline`, `site_backlog` (dados sem envio por tempo demais), `site_version_drift`
e `site_disk`. A página de SRE ganha um grupo **Sites**, e a lista de Agentes inclui os agentes vistos através dos sites.

## 6. Atualizações: automáticas, assinadas, em etapas, reversíveis

1. **Manifesto de release:** cada versão é publicada como um manifesto que lista:
   - a versão;
   - o **digest da imagem** de cada componente por arquitetura;
   - cada binário de agente com seu SHA-256;
   - a **faixa de protocolo** que ela fala;
   - se ela traz migrações de banco.

   O manifesto é **assinado** com uma chave de release guardada offline (Ed25519; as imagens também são assinadas com cosign). Sites e agentes carregam a chave pública, que pode ser trocada por um manifesto de troca de chave assinado.
2. **Versão desejada:** o SaaS atribui a cada site e a cada agente uma versão, do mesmo jeito que atribui configuração. Os sites convergem para ela.
3. **Política por organização ou site:**
   - um canal (estável ou beta);
   - **aprovação primeiro, por padrão:** um admin aprova uma versão, e ela é aplicada na próxima janela de manutenção
     do site (automático na janela é uma opção por site);
   - uma janela de manutenção (obrigatória em todo site);
   - uma versão fixa;
   - e **implantação em etapas** na frota toda: alguns sites canário primeiro, depois o resto, parando sozinha se os canários falharem.
4. **Aplicar num site** (o agente do site):
   1. conferir a assinatura;
   2. baixar as imagens pelo digest;
   3. verificações prévias (disco, compatibilidade);
   4. **backup**;
   5. aplicar (contêineres + migrações);
   6. verificações de saúde;
   7. informar.

   Se a saúde falhar, ele **volta** sozinho aos digests anteriores. As migrações são **expand/contract** (acrescentar primeiro, remover numa versão posterior), então voltar nunca exige restaurar o banco.
5. **Agentes** (TV, quiosque, PC, InfluxDB) usam um atualizador compartilhado (um pacote Go): conferir assinatura, baixar, verificar, guardar, reiniciar, manter a versão anterior para voltar. Isso generaliza a atualização remota que o agente de TV já tem (D77) e acrescenta a assinatura.

## 7. À prova do futuro entre versões

- **Toda mensagem diz sua versão.** Os envelopes levam `v`; os assuntos só ganham versão numa mudança incompatível (por exemplo, `site.v2.…`).
- **Capacidades são anunciadas.** Os heartbeats listam o que o emissor suporta, como o agente de TV já faz (`platform`, `mediamtxLog`); o SaaS só pede o que um site ou agente diz que sabe fazer.
- **Aditivo por padrão.** Campos novos são opcionais, campos desconhecidos são ignorados, e enums aceitam valores desconhecidos como "outro".
- **Janela de suporte N−2.** O SaaS atende a versão de protocolo atual e as duas anteriores. Um site mais antigo entra em **modo precisa atualizar**: continua rodando localmente, continua guardando dados e só aceita atualizações.
- **Estado desejado versionado.** Os documentos de configuração levam uma versão de esquema, e um site que não entende um documento pede a forma antiga.

## 8. Ligar plataformas entre si

Sim, como **pares**, com o mesmo mecanismo e outro escopo:

| Ligação | O que permite |
| --- | --- |
| **SaaS → site** | Gestão completa: configuração, comandos, atualizações, dados. Seção 2. |
| **Plataforma ↔ plataforma (pares)** | Duas instalações independentes, por exemplo o zc8 próprio de outra organização, compartilham dados escolhidos: dispositivos ou grupos públicos (as regras entre organizações da D1), mais gestão delegada opcional de sites específicos. Nenhuma gerencia a frota da outra sem delegação. |
| **Principal ↔ principal** | Dois SaaS para redundância ou regiões: a mesma ligação de pares, com dados espelhados por organização. |

## 9. Ordem de construção

1. **Sites:** o cadastro do site (código de uso único → NKey → JWT restrito), o heartbeat do agente do site e a lista de Sites.
2. **Ligação de dados:** leaf node mais sourcing do JetStream do stream DATA do site, com os dados pendentes visíveis, comparados com os dados locais do site.
3. **Configuração e comandos para baixo:** dispositivos e apps atribuídos a um site; comandos enfileirados enquanto ele está offline.
4. **Atualizações assinadas:** manifesto de release mais assinatura; o atualizador compartilhado para agentes; o agente do site aplicando atualizações com volta atrás; implantação em etapas.
5. **SRE e alertas de sites;** o InfluxDB do site como casa de armazenamento (D79), lido pelo seu agente.
6. **Ligações de pares entre plataformas.**

## 10. Decidido (07/12/2026)

1. **Nome:** o agente do site é o **`zc-agent`**.
2. **Quem é dono de sites:** os admins da plataforma, mais os donos e admins de organizações no plano **Enterprise** para os próprios sites.
3. **Padrão das atualizações:** **aprovação primeiro, aplicada numa janela de manutenção.** Automático na janela é uma
   opção por site; uma correção de segurança urgente ainda precisa da aprovação e então pode ser aplicada fora da janela.

## 11. O que está construído

| Parte | Onde |
| --- | --- |
| Sites, cadastro, política, atualizações, comandos, eventos | Esquema `sites` (`apps/api/src/db/sites/schema.ts`); rotas `apps/api/src/routes/sites.ts` (`/api/platform/sites`, `/api/orgs/:org/sites` nos planos com `sites`, `/api/sites/enroll`, `/api/sites/boot`) |
| O lado NATS | `apps/api/src/sites/agent.ts`: heartbeats, eventos de atualização, estado desejado, entrega de comandos; tarefas do líder para sites offline, aprovação automática e liberação das atualizações na janela, depois dos canários |
| Login do site | `services/nats-auth`, papel `site` |
| O agente do site | `services/zc-agent` (imagem `zc-agent`; perfil `site` do `deploy/node`) |
| Versões assinadas | `packages/go-update` (assinar, conferir, troca de chave, downloads conferidos com volta atrás); `tools/zc-release` (`keygen`, `sign`, `verify`, `rotate`) |
| Telas | Console da plataforma › Sites (com Versões), Administração › Sites (Enterprise); SRE › Sites |
| Dispositivos e apps num site (etapa 3) | `sites.site_devices`, `sites.sites.apps`; `src/sites/config.ts` monta a configuração do site; no site, `POST /api/site/apply` (`src/routes/site-local.ts`, token `sites.localToken` = `ZC_LOCAL_TOKEN`) a aplica |
| Alertas (etapa 5) | Alertas › modo "Problema em site" (`alerts.rules.site_id`, `site_check`): offline, dados à espera, disco cheio, atualização falhou, atrás da versão mais recente |
| Plataformas pares (etapa 6) | Um registro de site do tipo `peer` com um `share` (dados públicos, dispositivos escolhidos ou tudo); seu zc-agent repassa só isso |
| Kubernetes | Runbook [NATS: agentes e sites](/docs/pt-br/production/kubernetes/nats-agents-sites/) |

**Onde difere do desenho acima:**

- **Login (seção 4):** o zc-agent conecta com o sentinela sem permissões, como os outros agentes, e seu token é
  `zst1_{NKey pública}_{assinatura do nonce desta conexão}`. A chave privada continua sem sair do site, e um token
  capturado não serve em outra conexão (cada conexão tem seu nonce). O nats-auth acha o site pela chave pública.
  Revogação: um site desativado não entra de novo na hora; uma conexão aberta termina em até 10 minutos (a
  validade do seu JWT).
- **Ligação de dados (seção 3):** em vez de leaf node com sourcing do JetStream, o zc-agent repassa o stream DATA
  do site: um consumidor durável `zc-agent-uplink` no site, cada registro confirmado lá só depois que o JetStream do
  SaaS confirmou, `Nats-Msg-Id` mantido para descartar duplicatas. Os reenvios são exatos (D95): os registros saem
  estritamente na ordem do stream (um que falhou é repetido no lugar; depois de um reinício o consumidor é recriado
  a partir do seu ack floor), cada um leva `Zc8-Site-Stream`/`Zc8-Site-Seq`, e um que talvez já esteja no SaaS
  (reentregue, ou cuja confirmação se perdeu) pergunta pelo último registro repassado daquele dispositivo por
  direct get e é pulado quando já está lá. Só a janela de duplicatas de 30 s do SaaS deixava entrar duas vezes um
  reenvio depois de uma queda mais longa. O token da organização e o `org` do registro
  viram a organização do site no SaaS; o nats-auth só deixa um site publicar `data.{sua org}.>` (e ler esses
  assuntos por direct get). **Retenção num site (D95):** DATA 7 dias (a janela de recuperação automática; dimensione
  os bytes para isso), InfluxDB 30 dias para todas as classes (painéis locais sem internet, e a cópia para quedas mais
  longas: `lake backfill` a partir dele), sem lake. Streaming, não envio de arquivos: o InfluxDB e o lake do SaaS
  recebem os registros repassados como os locais. Nada muda nos
  servidores nem nos streams NATS do SaaS. Os dispositivos mantêm seus ids, então o SaaS reconhece um dispositivo
  do site quando a etapa 3 o atribuir ao site.
- **Entrega das atualizações:** comandos na fila e atualizações liberadas são enviados pela réplica da API que
  recebe o heartbeat do site (ela sempre tem NATS), não só pela líder das tarefas.
- **Saúde:** por ora, o resumo de SRE do site é o estado e os health checks dos seus contêineres.

**Aplicar uma versão num site:** conferir (com as chaves do próprio site) → verificações prévias (Docker, disco
livre, um comando de backup quando a versão migra) → baixar pelo digest → backup (`ZC_BACKUP_CMD`) → escrever
`zc-release.yaml` (o anterior guardado) e `docker compose up -d` → saúde (rodando e saudável dentro de
`ZC_HEALTH_TIMEOUT`) → concluída, ou voltar o override anterior e informar `rolled_back`. O agente se substitui por
último, a partir de um contêiner auxiliar.

**Dispositivos e apps num site (etapa 3):** o zc8 do próprio site recebe a organização, os apps escolhidos e os
dispositivos com os **mesmos ids** da plataforma (linhas do catálogo casadas pelo código; logins dos dispositivos
como hashes SHA-256). Os dados repassados não precisam de tradução. Um dispositivo tirado de um site é desativado
lá (`allow = false`), nunca excluído. Times, ativos e usuários continuam locais. Um dispositivo fica em no máximo
um site.

**Plataformas pares (etapa 6):** outra plataforma zc8 se cadastra como um site, do tipo `peer`. Ela não recebe
versões, configuração nem comandos daqui (só status e ressincronizar), e seu zc-agent repassa só o que o par
compartilha: dados públicos (`data.*.*.p.>`), dispositivos escolhidos ou tudo. Até seu agente saber o que
compartilhar, não repassa nada. Espelhar principal ↔ principal são duas ligações de par, uma em cada plataforma.
A gestão delegada dos sites de um par não está construída: cada plataforma gerencia os próprios sites.

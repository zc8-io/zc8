---
title: "NATS: agentes e sites (dez 2026)"
description: "As mudanças no NATS do cluster para os agentes de TV (D71, D74) e os sites gerenciados (D84): as permissões do usuário api, suas novas credenciais e as configurações de que os sites precisam."
---

**Aplique junto com a versão do zc8 que traz os agentes de TV no NATS e os Sites** (imagens do apps/api e
do nats-auth dessa versão). Antes dela, nada no cluster usa estes subjects; depois dela, o apps/api não
ouve agentes de TV nem sites até que isto seja feito.

## O que muda

| | Antes | Depois |
| --- | --- | --- |
| `api` publica | `commands.>`, KV, `svc.api.>`, `api.>`, `dji.cmd.>`, `ocpp.cmd.>` | acrescenta `ingest.>` (D71, leituras de câmeras), `zcmd.>`, `zctv.*.config` (D74), `scmd.>`, `site.*.cfg` (D84) |
| `api` assina | `_INBOX.>`, `rt.>`, `api.>` | acrescenta `zctv.*.hb`, `zctv.*.rd`, `zctvapi.>` (D74), `site.*.hb`, `site.*.evt`, `siteapi.>` (D84) |
| nats-auth | papéis device, member, orgadmin, public, service, kiosk, lns, dji, zctv | acrescenta o papel `site`: o zc-agent de um site entra com `zst1_{sua chave pública}_{sua assinatura do nonce da conexão}` |
| Streams, contas, os servidores NATS | — | sem mudança (os sites repassam seus dados para o `DATA` como sua organização) |

As mesmas mudanças rodam sozinhas nas instalações com Compose (`infra/docker/nats-bootstrap`,
`migrate_api_d71`, `migrate_api_d74`, `migrate_api_d84`).

## Passos (no ${ADMIN_HOST}, em `k8s/_storage/nats`)

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }

# 1. Permissões do usuário api (nada muda se já estiverem lá)
n edit user --account APP --name api \
  --allow-pub 'ingest.>,zcmd.>,zctv.*.config,scmd.>,site.*.cfg' \
  --allow-sub 'zctv.*.hb,zctv.*.rd,zctvapi.>,site.*.hb,site.*.evt,siteapi.>'
n describe user --account APP --name api        # confira: os novos subjects aparecem

# 2. O arquivo de credenciais mudou: recrie o Secret que o chart monta (zc8-nats-keys = a pasta out/ inteira)
n generate creds --account APP --name api > out/api.creds
kubectl -n zc8 create secret generic zc8-nats-keys --from-file=out/ \
  --dry-run=client -o yaml | kubectl apply -f -

# 3. Implante a versão: image.tag no my-values.yaml = a nova versão (novos apps/api e nats-auth),
#    o que também reinicia a API com as novas credenciais
helm diff upgrade zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
helm upgrade zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
kubectl -n zc8 rollout status deploy/zc8-api

# 4. O backup das chaves pega a mudança sozinho às 00:00 (offsite-backup.sh); ou agora:
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
```

Não precisa de `nsc push`: os usuários não ficam no servidor, e o JWT da conta não muda. Sem reiniciar o NATS.

## Depois, no zc8 (/admin › Configurações › Sites)

| Configuração | Valor |
| --- | --- |
| `sites.natsUrl` | O endereço NATS que os sites discam de fora: `tls://${ZC8_HOST}:4222` pelo Kong, ou `wss://${ZC8_HOST}/nats`. Vazio = o endereço dos players (`nats.displayUrl`). |
| `sites.releaseKeys` | A(s) chave(s) pública(s) de release do `zc-release keygen` (a chave privada fica offline). Sem nenhuma, todo envio de versão é recusado. |

## Conferir

Crie um site em /admin › Sites e inicie o zc-agent dele com o código de uso único. Depois:

```bash
kubectl -n zc8 logs deploy/zc8-nats-auth | grep 'grant site'     # grant site site:<id>
```

O site aparece online em /admin › Sites em até 30 s.

## Voltar atrás

```bash
n edit user --account APP --name api --rm 'scmd.>,site.*.cfg,site.*.hb,site.*.evt,siteapi.>'
n generate creds --account APP --name api > out/api.creds   # depois o Secret de novo (passo 2) e um rollout restart do zc8-api
```

Os sites ficam offline no zc8 e continuam rodando e guardando seus dados localmente; nada mais muda.

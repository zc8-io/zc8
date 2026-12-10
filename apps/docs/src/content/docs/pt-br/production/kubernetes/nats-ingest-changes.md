---
title: "NATS: mudanças na entrada (nov 2026)"
description: "O que mudou no NATS do cluster quando o INGEST substituiu o RAW."
---

:::tip[Arquivos desta página]
Servidos em `$DOCS/files/kubernetes/nats/` ([todos os arquivos](/docs/pt-br/reference/files/)). Carregue seus [valores do site](/docs/pt-br/production/kubernetes/site-values/) uma vez; `zc8_fetch kubernetes/nats` baixa esta pasta com eles preenchidos, e as linhas `kubectl apply -f` abaixo já apontam para os arquivos servidos.
:::

**Aplique quando os serviços do zc8 que usam isto estiverem prontos para o deploy — não antes.** Nada no
cluster usa ainda o RAW, o parser ou os adaptadores, então a ordem é livre, mas as creds antigas do
`parser` deixam de corresponder ao novo projeto depois de aplicado.

## O que muda

| | Antes | Depois |
| --- | --- | --- |
| Stream | `RAW` em `telemetry.raw.>` (escrito pelo parser) | `INGEST` em `ingest.>` (toda entrada como chegou; o parser lê com um consumidor durável) |
| `parser` | sub `ingest.>` (core) | só sub `_INBOX.>`; o pub ganha `$JS.ACK.INGEST.>`, `svc.parser.>` |
| `dispatcher`, `outputs`, `api` | — | o pub ganha `svc.<user>.>` (heartbeats) |
| `adapters` | não existia | novo: pub `ingest.>`, `svc.adapters.>`; sub `_INBOX.>` |
| Papel de dispositivo (scoped key) | pub `ingest.{org}.{device}` | sem mudança — o stream guarda as publicações simples do dispositivo |

Verificado na cópia local de 3 nós: `test/test_grants.py` 45/45 (6 verificações novas para o INGEST
e os `adapters`).

## Passos (no ${ADMIN_HOST}, em `k8s/_storage/nats`)

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }
APP_SK=$(n describe account APP --json | jq -r '.nats.signing_keys[] | select(type=="string")')

# 1. Permissões
n edit user --account APP --name parser --rm 'ingest.>' \
  --allow-pub '$JS.ACK.INGEST.>,svc.parser.>'
n edit user --account APP --name dispatcher --allow-pub 'svc.dispatcher.>'
n edit user --account APP --name outputs    --allow-pub 'svc.outputs.>'
n edit user --account APP --name api        --allow-pub 'svc.api.>'
n add user  --account APP --name adapters -K "$APP_SK" \
  --allow-sub '_INBOX.>' --allow-pub 'ingest.>,svc.adapters.>'
n describe user --account APP --name parser        # confira: sem sub ingest.>; pubs novos presentes

# 2. Novos arquivos de creds (o JWT de um usuário mudou, então o arquivo de creds dele mudou)
for u in parser dispatcher outputs api adapters; do
  n generate creds --account APP --name "$u" > "out/$u.creds"
done
# Recrie os Secrets do Kubernetes dos serviços nos namespaces onde rodam, por exemplo:
#   kubectl -n zc8 create secret generic nats-parser-creds --from-file=nats.creds=out/parser.creds \
#     --dry-run=client -o yaml | kubectl apply -f -

# 3. Troca de stream (o RAW está vazio: nada o usa ainda)
kubectl -n nats exec deploy/nats-box -- nats stream info RAW -j | jq '.state.messages'   # 0
kubectl -n nats exec deploy/nats-box -- nats stream rm RAW -f
kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh                           # cria o INGEST, pula o resto
kubectl -n nats exec deploy/nats-box -- nats stream ls                                     # COMMANDS DATA INGEST SVC

# 4. O backup das chaves pega a mudança sozinho às 00:00 (offsite-backup.sh); ou agora:
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
```

Não é preciso `nsc push`: os usuários não ficam no servidor, e o JWT da conta não muda. Sem reiniciar o
NATS, sem mudança no Helm.

## Reversão

`nats stream rm INGEST -f`, recrie o RAW a partir do `03-streams.sh` anterior (histórico do Git),
restaure o `.nsc` anterior de `backups/` (age) e gere as creds de novo.

---
title: Valores do site e arquivos servidos
description: Os valores que todo runbook usa para a sua instalação, e como aplicar os manifestos e scripts que estas docs servem.
---

Os runbooks do Kubernetes foram escritos para qualquer instalação. Onde um valor é seu — um endereço, um
nome de host, a pasta onde você guarda os runbooks — eles mostram uma variável como `${ADMIN_HOST}`. Você
as define uma vez em um arquivo `site.env` na máquina de administração; os comandos e os arquivos servidos
usam esses valores.

## 1. O seu `site.env`

Guarde-o na máquina de administração (não em um repositório público: ele mapeia a sua rede).

```bash
# --- onde estão estas docs: o /docs da sua instância serve os arquivos da versão que ela roda
DOCS=https://zc8.io/docs

# --- máquina de administração (roda kubectl/helm, guarda chaves e runbooks, hospeda o Garage de backup)
ADMIN_HOST=admin-host                 # o nome dela
ADMIN_HOST_IP=10.0.0.2                # o endereço dela (Garage S3 na :3900)
ADMIN_USER=admin                      # o usuário que roda os jobs noturnos
K8S_DIR=/home/admin/k8s               # pasta com os runbooks, as chaves e os logs

# --- nós do cluster
NODE_SUBNET=10.0.0.0/24
CP1_IP=10.0.0.100
CP2_IP=10.0.0.101
CP3_IP=10.0.0.102
WORKER1_IP=10.0.0.10
WORKER2_IP=10.0.0.11
WORKER3_IP=10.0.0.12
WORKER4_IP=10.0.0.13
INGRESS_LB_IP=10.0.0.200              # o endereço de LoadBalancer do ingress controller
LAN_IP=192.168.1.10                   # uma máquina de desenvolvimento na rede local (só as notas de engenharia usam)

# --- nomes
DOMAIN=exemplo.edu.br
ZC8_HOST=zc8.exemplo.edu.br           # o endereço público do zc8 (web, /api, /nats)
NATS_HOST=nats.exemplo.edu.br         # só se o NATS também tiver um nome próprio
GRAFANA_HOST=grafana.exemplo.edu.br
LNS_HOST=lns.exemplo.edu.br           # um network server LoRaWAN (ChirpStack)

# --- e-mail e cópia externa
SMTP_USER=alertas@exemplo.edu.br      # a caixa que envia os alertas
ALERT_EMAIL_TO=operacao@exemplo.edu.br  # quem os recebe
OFFSITE_FOLDER=k8s-backups            # pasta da cópia externa criptografada

# --- as variáveis que o envsubst pode preencher (só estas: os scripts mantêm as próprias $variáveis)
SITE_VARS='$ADMIN_HOST $ADMIN_HOST_IP $ADMIN_USER $K8S_DIR $NODE_SUBNET $INGRESS_LB_IP $CP1_IP $CP2_IP $CP3_IP $WORKER1_IP $WORKER2_IP $WORKER3_IP $WORKER4_IP $LAN_IP $DOMAIN $ZC8_HOST $NATS_HOST $GRAFANA_HOST $LNS_HOST $SMTP_USER $ALERT_EMAIL_TO $OFFSITE_FOLDER'
```

Carregue-o em todo shell em que for seguir um runbook:

```bash
set -a; . ./site.env; set +a
```

O `envsubst` vem com o gettext (`sudo apt install gettext-base` no Debian/Ubuntu).

## 2. Arquivos servidos

Cada manifesto, arquivo de values e script que os runbooks usam é servido por estas docs em
`$DOCS/files/<caminho>` — veja [Arquivos](/docs/pt-br/reference/files/) para a lista com checksums. A página
mostra o arquivo exato, então o que você lê é o que você aplica.

**Versões.** Cada instância do zc8 serve as próprias docs em `https://<seu-zc8>/docs`, e os arquivos delas
correspondem à versão que ela roda. `https://zc8.io/docs` é a versão mais recente. Aponte `DOCS` para a que
você está instalando.

**Aplicando.** Arquivos sem marcadores são aplicados direto da URL; arquivos com marcadores passam antes pelo
`envsubst` com os seus valores do site. Os comandos dos runbooks já vêm na forma certa:

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-storage.yaml"
curl -fsSL "$DOCS/files/kubernetes/postgres/pg-objectstore.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
helm upgrade --install kps prometheus-community/kube-prometheus-stack -n monitoring --version 92.21.2 \
  -f <(curl -fsSL "$DOCS/files/kubernetes/monitoring/values-kps.yaml" | envsubst "$SITE_VARS")
```

**Pastas inteiras.** Scripts que leem arquivos ao lado deles (um script de verificação lendo o arquivo de
values, o bootstrap do NATS escrevendo `out/`) rodam a partir de uma cópia local. `zc8_fetch` baixa uma
pasta com os seus valores já preenchidos:

```bash
zc8_fetch() {   # zc8_fetch kubernetes/monitoring  -> ./kubernetes/monitoring/*, valores do site preenchidos
  curl -fsSL "$DOCS/files/index.txt" | grep "^$1/" | while read -r f; do
    mkdir -p "$(dirname "$f")"
    curl -fsSL "$DOCS/files/$f" | envsubst "$SITE_VARS" > "$f"
    case "$f" in *.sh) chmod +x "$f" ;; esac
  done
  echo "fetched $1 ($(curl -fsSL "$DOCS/files/VERSION"))"
}
zc8_fetch kubernetes/monitoring && cd kubernetes/monitoring && bash verify-kps.sh
```

Coloque a função no `~/.bashrc`, ao lado do `site.env`. Baixe de novo depois de atualizar o zc8 para pegar
os arquivos da nova versão; um `diff` com a sua cópia mostra o que mudou.

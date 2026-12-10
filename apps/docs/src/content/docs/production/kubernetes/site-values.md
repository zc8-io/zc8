---
title: Site values and served files
description: The values every runbook uses for your installation, and how to apply the manifests and scripts these docs serve.
---

The Kubernetes runbooks are written for any installation. Where a value is yours — an address, a host
name, the folder where you keep the runbooks — they show a variable like `${ADMIN_HOST}`. You set
them once in a `site.env` file on your admin machine; the commands and served files use them.

## 1. Your `site.env`

Keep it on the admin machine (not in a public repository: it maps your network).

```bash
# --- where these docs are: your instance's /docs serves the files matching the version it runs
DOCS=https://zc8.io/docs

# --- admin machine (runs kubectl/helm, keeps keys and runbooks, hosts the Garage backup store)
ADMIN_HOST=admin-host                 # its host name
ADMIN_HOST_IP=10.0.0.2                # its address (Garage S3 at :3900)
ADMIN_USER=admin                      # the user that runs the nightly jobs
K8S_DIR=/home/admin/k8s               # folder with the runbooks, keys and logs

# --- cluster nodes
NODE_SUBNET=10.0.0.0/24
CP1_IP=10.0.0.100
CP2_IP=10.0.0.101
CP3_IP=10.0.0.102
WORKER1_IP=10.0.0.10
WORKER2_IP=10.0.0.11
WORKER3_IP=10.0.0.12
WORKER4_IP=10.0.0.13
INGRESS_LB_IP=10.0.0.200              # the ingress controller's LoadBalancer address
LAN_IP=192.168.1.10                   # a development machine on the LAN (only the engineering notes use it)

# --- names
DOMAIN=example.edu.br
ZC8_HOST=zc8.example.edu.br           # zc8's public address (web, /api, /nats)
NATS_HOST=nats.example.edu.br         # only if NATS also has a name of its own
GRAFANA_HOST=grafana.example.edu.br
LNS_HOST=lns.example.edu.br           # a LoRaWAN network server (ChirpStack)

# --- mail and off-site copy
SMTP_USER=alerts@example.edu.br       # the mailbox alerts are sent from
ALERT_EMAIL_TO=ops@example.edu.br     # who receives them
OFFSITE_FOLDER=k8s-backups            # folder of the encrypted off-site copy

# --- the variables envsubst may fill (only these: scripts keep their own $variables)
SITE_VARS='$ADMIN_HOST $ADMIN_HOST_IP $ADMIN_USER $K8S_DIR $NODE_SUBNET $INGRESS_LB_IP $CP1_IP $CP2_IP $CP3_IP $WORKER1_IP $WORKER2_IP $WORKER3_IP $WORKER4_IP $LAN_IP $DOMAIN $ZC8_HOST $NATS_HOST $GRAFANA_HOST $LNS_HOST $SMTP_USER $ALERT_EMAIL_TO $OFFSITE_FOLDER'
```

Load it in every shell you follow a runbook from:

```bash
set -a; . ./site.env; set +a
```

`envsubst` comes with gettext (`sudo apt install gettext-base` on Debian/Ubuntu).

## 2. Served files

Every manifest, values file and script the runbooks use is served by these docs at
`$DOCS/files/<path>` — see [Files](/docs/reference/files/) for the list with checksums. The page shows the
exact file, so what you read is what you apply.

**Versions.** Each zc8 instance serves its own docs at `https://<your-zc8>/docs`, and its files match the
version it runs. `https://zc8.io/docs` is the latest release. Point `DOCS` at the one you are installing.

**Applying.** Files without placeholders apply straight from the URL; files with placeholders go through
`envsubst` with your site values first. The runbooks' commands already have the right form:

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-storage.yaml"
curl -fsSL "$DOCS/files/kubernetes/postgres/pg-objectstore.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
helm upgrade --install kps prometheus-community/kube-prometheus-stack -n monitoring --version 92.21.2 \
  -f <(curl -fsSL "$DOCS/files/kubernetes/monitoring/values-kps.yaml" | envsubst "$SITE_VARS")
```

**Whole folders.** Scripts that read files next to them (a check script reading the values file, the
NATS bootstrap writing `out/`) run from a local copy. `zc8_fetch` downloads one folder with your values
filled in:

```bash
zc8_fetch() {   # zc8_fetch kubernetes/monitoring  -> ./kubernetes/monitoring/*, site values filled in
  curl -fsSL "$DOCS/files/index.txt" | grep "^$1/" | while read -r f; do
    mkdir -p "$(dirname "$f")"
    curl -fsSL "$DOCS/files/$f" | envsubst "$SITE_VARS" > "$f"
    case "$f" in *.sh) chmod +x "$f" ;; esac
  done
  echo "fetched $1 ($(curl -fsSL "$DOCS/files/VERSION"))"
}
zc8_fetch kubernetes/monitoring && cd kubernetes/monitoring && bash verify-kps.sh
```

Put the function in `~/.bashrc` next to `site.env`. Re-fetch after upgrading zc8 to get the files of the
new version; `diff` against your copy shows what changed.

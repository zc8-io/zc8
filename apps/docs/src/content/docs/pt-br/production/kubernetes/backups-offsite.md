---
title: "Cópia externa (rclone)"
description: "A cópia noturna criptografada do Garage para o SharePoint com rclone crypt: configuração, restauração e verificações."
---

:::tip[Arquivos desta página]
Servidos em `$DOCS/files/backups/` ([todos os arquivos](/docs/pt-br/reference/files/)). Carregue seus [valores do site](/docs/pt-br/production/kubernetes/site-values/) uma vez; `zc8_fetch backups` baixa esta pasta com eles preenchidos, e as linhas `kubectl apply -f` abaixo já apontam para os arquivos servidos.
:::

Toda noite o `offsite-backup.sh` copia os backups do cluster do Garage no `${ADMIN_HOST}` para uma
biblioteca de documentos do SharePoint, criptografados pelo rclone, e faz um backup criptografado das
chaves do NATS quando elas mudam. Ele existe porque o Garage e o ${ADMIN_HOST} são uma máquina só: sem uma
cópia externa, perder aquele disco perderia todos os backups de uma vez.

`k8s/` abaixo = `${K8S_DIR}`.

## Conteúdo

1. [O que é copiado](#1-o-que-é-copiado)
2. [Configuração (uma vez)](#2-configuração-uma-vez)
3. [Execução e agendamento](#3-execução-e-agendamento)
4. [Olhando os backups](#4-olhando-os-backups)
5. [Restaurações](#5-restaurações)
6. [Segredos e quem os guarda](#6-segredos-e-quem-os-guarda)
7. [Solução de problemas](#7-solução-de-problemas)
8. [Outro destino: Cloudflare R2, Backblaze B2, AWS S3](#8-outro-destino-cloudflare-r2-backblaze-b2-aws-s3)

---

## 1. O que é copiado

```
Postgres pg-main ─Barman (cluster), WAL contínuo + base 20:00────▶ Garage pg-backups   ─┐
NATS            ─CronJob nats-backup (cluster), 23:30────────────▶ Garage nats-backups ─┼─ offsite-backup.sh 00:00 ─▶ SharePoint
Chaves do NATS  ─passo 0 deste script, só quando mudam────────────▶ _storage/nats/backups ┘   spc:pg-backups, spc:nats-backups, spc:nsc
```

| Origem | Caminho externo | Mantido fora | Mantido na origem |
| --- | --- | --- | --- |
| Garage `pg-backups` | `spc:pg-backups` | 30 dias | 7 dias (retenção do `pg-backup-store`) |
| Garage `nats-backups` | `spc:nats-backups` | 30 dias | 14 dias (o CronJob apaga) |
| o `_storage/nats/backups/zc8-nsc-*.tar.gz.age` mais novo | `spc:nsc` | todos (alguns KB cada) | todos |

Como o script se comporta:

- **Copia, nunca espelha.** Um arquivo apagado ou perdido no Garage continua fora. Se um bucket estiver
  vazio ou ilegível, a execução falha em vez de mexer no SharePoint.
- **Apaga por idade** só o que tem mais de 30 dias fora (`KEEP_DAYS`).
- **Chaves do NATS:** calcula o hash de `.nsc` + `out`; se algo mudou desde a última execução, escreve um novo
  `zc8-nsc-<data>-<hora>.tar.gz.age` criptografado com a chave **pública** do age (nenhum segredo em disco
  para isso). Recusa arquivos com menos de 1 KB (um arquivo vazio).
- **Código de saída** como os health checks: `0` OK, `1` aviso, `2` falha. Uma execução por vez (arquivo de trava).

## 2. Configuração (uma vez)

Tudo no ${ADMIN_HOST}.

### 2.1 rclone

Instale a versão atual (o pacote da distribuição é velho demais para o SharePoint):

```bash
curl https://rclone.org/install.sh | sudo bash
rclone version                      # >= 1.68
```

### 2.2 Conexão com o SharePoint (`sp`)

O ${ADMIN_HOST} não tem navegador, então o login da Microsoft acontece no navegador do seu notebook, por um
túnel SSH:

```bash
# ${ADMIN_HOST}: inicia o login; mostra um link http://127.0.0.1:53682/auth?state=… e espera
rclone authorize "onedrive"
```

```bash
# notebook, segundo terminal: encaminha a porta, mantenha aberto
ssh -L 53682:127.0.0.1:53682 ${ADMIN_USER}@${ADMIN_HOST_IP}
```

Abra o link mostrado no notebook (uma janela anônima para escolher outra conta), entre com a conta Microsoft
365 da instituição e aceite. O ${ADMIN_HOST} mostra um bloco de token `{"access_token":…}`: copie-o (é uma credencial —
não cole em nenhum outro lugar), feche o túnel, e então:

```bash
rclone config
```

| O rclone pergunta | Resposta |
| --- | --- |
| `e/n/d/r/c/s/q>` | `n`, nome `sp`, armazenamento `onedrive` |
| client_id, client_secret | Enter (vazio) |
| region | `global` |
| Edit advanced config? | `n` |
| Use web browser to automatically authenticate? | `n`, depois cole o bloco do token |
| Type of connection | "Sharepoint site URL" |
| URL | o site do Time, em Teams → Arquivos → Abrir no SharePoint, ex. `https://<org>.sharepoint.com/sites/<time>` |
| Drive | a biblioteca de documentos (normalmente `Documents`) |
| Keep this remote? | `y`, depois `q` |

```bash
rclone mkdir sp:${OFFSITE_FOLDER}
rclone lsd sp:
```

"Need admin approval" no login significa que a TI da instituição bloqueia o app do rclone no Microsoft 365:
peça à TI, ou use outro destino (§8).

### 2.3 Camada de criptografia (`spc`)

```bash
rclone config
```

| O rclone pergunta | Resposta |
| --- | --- |
| `e/n/d/r/c/s/q>` | `n`, nome `spc`, armazenamento `crypt` |
| remote | `sp:${OFFSITE_FOLDER}` |
| filename_encryption | `off` (nomes legíveis, `.bin` acrescentado; conteúdos ainda criptografados) |
| directory_name_encryption | `false` |
| password | `g`, 128 bits — **guarde no gerenciador de senhas** |
| password2 (salt) | `g`, 128 bits — **guarde também** |
| Edit advanced config? | `n` (ou Enter em toda pergunta: tudo padrão; `no_data_encryption` precisa ficar `false`) |
| Keep this remote? | `y`, depois `q` |

```bash
rclone config show spc
#   type = crypt, remote = sp:${OFFSITE_FOLDER}, filename_encryption = off,
#   directory_name_encryption = false, password/password2 = *** ENCRYPTED ***
echo test > /tmp/spc-test.txt && rclone copy /tmp/spc-test.txt spc: && rclone ls spc: && rclone ls sp:${OFFSITE_FOLDER}
rclone delete spc: && rm /tmp/spc-test.txt
```

O `spc:` mostra `spc-test.txt`, o `sp:` mostra `spc-test.txt.bin`. Baixar um `.bin` pelo Teams dá bytes
embaralhados: restaure só pelo `spc:`.

**Por que os nomes são legíveis:** a primeira configuração usou `filename_encryption = standard` com
`base32768`, que mostra todo nome no Teams como caracteres que parecem chineses. Nomes legíveis foram
preferidos; eles revelam só nomes de arquivos e pastas (WAL do Postgres, nomes de streams do NATS, datas),
nunca conteúdos. Para trocar uma cópia existente: `rclone delete
sp:${OFFSITE_FOLDER} --rmdirs --onedrive-hard-delete`, `rclone config update spc
filename_encryption off directory_name_encryption false`, rode o script de novo.

### 2.4 Chave somente leitura do Garage

```bash
alias garage="docker exec -ti garage /garage"
garage key create offsite-reader                       # anote o Key ID e a Secret key
garage bucket allow --read pg-backups   --key offsite-reader
garage bucket allow --read nats-backups --key offsite-reader
```

```bash
mkdir -p ~/.config && umask 077
cat > ~/.config/offsite-backup.env <<'EOF'
GARAGE_ACCESS_KEY_ID=GK...
GARAGE_SECRET_ACCESS_KEY=...
EOF
chmod 600 ~/.config/offsite-backup.env                 # edite os dois valores no arquivo, não em um chat
```

### 2.5 age (para os backups das chaves do NATS)

```bash
sudo apt install -y age
```

A chave pública usada (`age13566dplgp8…`) está definida no script (`AGE_RECIPIENT`); a chave privada dela fica
só no gerenciador de senhas (`../nats/README.md` §12.3).

## 3. Execução e agendamento

```bash
cd k8s/_storage/offsite
DRY_RUN=1 ./offsite-backup.sh; echo "exit=$?"         # mostra o que aconteceria, não muda nada
./offsite-backup.sh; echo "exit=$?"
```

Uma boa execução:

```
… start (dest spc:, keep 30d)
… OK    nsc keys unchanged since last backup
… OK    pg-backups: 412 objects in Garage, off-site copy up to date
… OK    nats-backups: 27 objects in Garage, off-site copy up to date
… OK    nsc: zc8-nsc-2026-11-06.tar.gz.age (4d old)
… done: OK
```

Agendado no crontab do ${ADMIN_HOST} às 00:00 (crontab completo em `../README.md`):

```
0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $L/offsite-backup.log 2>&1
```

Configurações (variáveis de ambiente, todas com padrão): `ENV_FILE`, `GARAGE_ENDPOINT`
(`http://${ADMIN_HOST_IP}:3900`), `DEST` (`spc:`), `KEEP_DAYS` (30), `K8S_DIR`, `NATS_DIR`,
`NSC_GLOB`, `NSC_MAX_AGE_DAYS` (90: avisa se o backup de chaves mais novo for mais velho), `AGE_RECIPIENT`,
`DRY_RUN`.

## 4. Olhando os backups

```bash
rclone tree spc: --level 3                 # SharePoint, nomes reais, visão decifrada
rclone ls spc:nats-backups | tail
rclone size spc:                           # total fora do local
tail -30 k8s/_storage/logs/offsite-backup.log
```

O Garage no ${ADMIN_HOST} (mesma chave somente leitura do script):

```bash
set -a; . ~/.config/offsite-backup.env; set +a
export RCLONE_CONFIG_GARAGE_TYPE=s3 RCLONE_CONFIG_GARAGE_PROVIDER=Other \
  RCLONE_CONFIG_GARAGE_ENDPOINT=http://${ADMIN_HOST_IP}:3900 RCLONE_CONFIG_GARAGE_REGION=us-east-1 \
  RCLONE_CONFIG_GARAGE_FORCE_PATH_STYLE=true \
  RCLONE_CONFIG_GARAGE_ACCESS_KEY_ID=$GARAGE_ACCESS_KEY_ID RCLONE_CONFIG_GARAGE_SECRET_ACCESS_KEY=$GARAGE_SECRET_ACCESS_KEY
rclone lsd garage:nats-backups/cluster
rclone size garage:pg-backups; rclone size garage:nats-backups
```

No Teams, a biblioteca mostra `pg-backups`, `nats-backups`, `nsc` com arquivos `.bin`. Olhe, não mexa:
renomear ou editar um arquivo ali o torna ilegível para o rclone.

Cota do SharePoint: Teams → Arquivos → Abrir no SharePoint → ⚙ → Informações do site. As exclusões usam
`--onedrive-hard-delete`, então não se acumulam na lixeira.

## 5. Restaurações

Normalmente as restaurações vêm do Garage (runbook do Postgres §10, runbook do NATS §12.2). O SharePoint é
para quando o Garage ou o ${ADMIN_HOST} se foi.

**Postgres, Garage perdido:** traga o Garage de volta (disco ou máquina nova, runbook do Postgres §5),
recrie o bucket e as chaves, depois copie os backups de volta e restaure como sempre:

```bash
rclone copy spc:pg-backups garage-rw:pg-backups -P      # garage-rw = um remote com uma chave de leitura e escrita
# depois o cluster de restauração do runbook do Postgres §10
```

**GAPS do NATS:** `rclone copy spc:nats-backups/cluster/<timestamp>/KV_GAPS ./KV_GAPS`, depois
`nats stream restore ./KV_GAPS` (runbook do NATS §12.2).

**Chaves do NATS:**

```bash
rclone copy spc:nsc ./restore-nsc                         # decifrado pelo rclone (o .age continua)
age -d -i key.txt ./restore-nsc/zc8-nsc-<mais-novo>.tar.gz.age | tar xzf -   # chave privada do age, do gerenciador de senhas
shred -u key.txt
```

**${ADMIN_HOST} perdido por inteiro:** em uma nova máquina de administração, instale o rclone e recrie o `sp`
(§2.2) e o `spc` (§2.3) com **as mesmas duas senhas** do gerenciador de senhas — o rclone então consegue ler
tudo. Restaure primeiro as chaves do NATS (elas recriam o acesso ao NATS), depois o Garage e o Postgres.

Teste uma restauração a partir do `spc:` a cada três meses, junto com o teste de restauração do Postgres.

## 6. Segredos e quem os guarda

| Segredo | Onde | Sem ele |
| --- | --- | --- |
| senha + salt do `spc` | gerenciador de senhas (e no `~/.config/rclone/rclone.conf` do ${ADMIN_HOST}, ofuscado) | a cópia externa nunca mais pode ser lida |
| chave privada do age | só no gerenciador de senhas | os backups das chaves do NATS não abrem |
| token do SharePoint | `rclone.conf` no ${ADMIN_HOST}, renovado pelo rclone a cada execução | entre de novo (§2.2) |
| chave `offsite-reader` do Garage | `~/.config/offsite-backup.env` (600) | o script não lê o Garage; recrie a chave |

O token pertence à conta que fez o login: se essa conta for desativada ou a senha dela mudar, as execuções
falham até o §2.2 ser repetido (`rclone config reconnect sp:` precisa de um navegador, então use o túnel). Uma
conta de serviço dedicada da TI evita isso.

## 7. Solução de problemas

| Sintoma | Causa | Solução |
| --- | --- | --- |
| `zsh: no matches found: zc8-nsc-*.tar.gz.age` | executado de uma pasta sem o arquivo | `cd` para a pasta certa; o script usa caminhos completos |
| `rclone: command not found` (cron ou shell) | rclone não instalado, ou fora do `PATH` do cron | §2.1; o crontab define `PATH=/usr/local/bin:/usr/bin:/bin` |
| `xdg-open: executable file not found` no `rclone authorize` | sem navegador no ${ADMIN_HOST} | túnel SSH (§2.2) |
| `bind: Address already in use` no túnel | um túnel antigo ainda aberto no notebook | feche-o e tente de novo |
| Nomes de pastas parecem chineses no Teams | `filename_encryption = standard` + `base32768` | troque para `off` (§2.3) |
| `FAIL pg-backups: empty or unreadable in Garage` | Garage fora do ar, chave errada, ou bucket realmente vazio | `docker ps`, `garage bucket info pg-backups`; a cópia externa não é tocada |
| `FAIL nsc: … under 1 KB` | um arquivo vazio em `backups/` | apague-o e rode de novo (`../nats/README.md` §12.3) |
| `WARN nsc backup is N days old` | nenhuma mudança de chave em 90 dias | normal; reduza `NSC_MAX_AGE_DAYS` ou ignore |
| `FAIL another run is still active` | execução anterior ainda enviando | deixe terminar; confira o log |
| Erros de token / `invalid_grant` | login da Microsoft expirou ou foi revogado | refaça o §2.2 (mantenha o mesmo nome `sp`) |

## 8. Outro destino: Cloudflare R2, Backblaze B2, AWS S3

Só o remote base muda; o `spc` e o script continuam iguais:

```bash
rclone config        # n → nome "sp" → s3 → provider Cloudflare | Other (B2) | AWS → chaves, endpoint
rclone config update spc remote sp:<bucket>/${OFFSITE_FOLDER}
```

O `--onedrive-hard-delete` é ignorado em remotes que não são OneDrive. Em object storage na nuvem, ligar o
versionamento ou o object lock do bucket protege a cópia até de um ${ADMIN_HOST} comprometido.

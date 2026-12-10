---
title: Releases e atualizações de agentes
description: Como uma release do zc8 é construída no GitHub, assinada offline e distribuída para sites e agentes nativos (D84, D97).
---

Uma release do zc8 é **uma versão para tudo**: cada imagem de contêiner, fixada por digest, e o binário de cada agente
nativo, fixado por SHA-256, num manifesto assinado com uma chave Ed25519 guardada offline. Sites (o zc-agent) e agentes
nativos (o player de quiosque) só rodam uma release depois de conferir essa assinatura com as chaves que **eles**
carregam, então a plataforma, o banco dela ou o GitHub sozinhos nunca conseguem fazê-los rodar algo não assinado.

| Quem | Faz |
| --- | --- |
| GitHub Actions (`.github/workflows/release.yaml`) | constrói as imagens e os binários dos agentes de uma tag, publica e escreve o manifesto **não assinado** |
| O responsável pelas releases | guarda a chave offline, assina o manifesto, publica a Release do GitHub, envia a release assinada à plataforma |
| A plataforma | oferece a release aos sites (aprovação primeiro, canários, janela de manutenção) e aos agentes (**Quiosque › Atualizar agente**) |

## Uma vez: a chave de release

Numa máquina offline (ou num token de hardware), com `tools/zc-release`:

```sh
zc-release keygen -out release.key        # mostra a chave PÚBLICA; release.key nunca sai desta máquina
```

Coloque a chave pública em três lugares:

- a configuração da plataforma **`sites.releaseKeys`** (/admin › Configurações): quais assinaturas a plataforma aceita;
- o **`ZC_RELEASE_KEYS`** de cada site (o `.env` dele): quais assinaturas o zc-agent dele aceita;
- a variável do repositório **`ZC_RELEASE_KEYS`** (GitHub › Settings › Variables): embutida nos agentes nativos.

Guarde uma segunda chave em outro lugar. Para trocar as chaves depois, assine uma lista de chaves com uma chave em que
os agentes já confiam (`zc-release rotate -key release.key -new "<pub>,<pub>" -out keys.json`).

## Cada release

1. **Versão.** Ajuste `VERSION` (semver: `1.4.0`, ou `1.4.0-beta.1` para o canal beta), faça merge na `main` e crie a tag:

   ```sh
   git tag v1.4.0 && git push origin v1.4.0
   ```

2. **Construir (GitHub).** O workflow `release` envia cada imagem para `ghcr.io/<dono>/<nome>:1.4.0` (amd64 e arm64),
   constrói os binários dos agentes e cria uma Release **rascunho** no GitHub com os binários e o `manifest.json`:
   imagens por digest, binários pela URL do asset e pelo SHA-256. Uma tag `-beta` gera uma release beta.

3. **Conferir.** Leia o `manifest.json`. Use `"migrations": false` só quando a release não tiver migração de banco (os
   sites então pulam o backup antes de atualizar). `protocol` é a faixa do protocolo dos sites (`SITE_PROTOCOL` em
   `apps/api/src/sites/releases.ts`): aumente junto com essa constante.

4. **Assinar (offline).**

   ```sh
   zc-release sign   -key release.key -in manifest.json -out release.json
   zc-release verify -keys "<chave pública>" -in release.json
   ```

5. **Publicar.** Anexe o `release.json` à Release rascunho do GitHub e publique. As URLs dos binários só funcionam
   depois de publicada.

6. **Oferecer.** Envie o `release.json` em **/admin › Sites › Releases**. A plataforma confere com `sites.releaseKeys`.
   - **Sites** recebem conforme configurado: aprovação primeiro, os sites canário, depois a janela de manutenção de
     cada site. Cada zc-agent confere a assinatura ele mesmo, faz backup, atualiza e desfaz sozinho se o site não
     voltar saudável.
   - **Players de quiosque** (`kiozc-agent`): **Quiosque › Atualizar agente** num player, ou a cada 6 horas nos players
     com `auto_update=true`. O player baixa pela plataforma (`/api/agents/download/...`; a plataforma confere o arquivo
     com o SHA-256 assinado antes), confere de novo, guarda o binário anterior e reinicia. Uma versão que não chega à
     plataforma em três partidas é desfeita.

7. **Retirar** uma release ruim em /admin › Sites › Releases: ela deixa de ser oferecida (sites que já estão nela
   ficam até uma mais nova).

## Primeira instalação de um agente nativo

Players novos instalam pela plataforma, que serve a release estável mais nova:

```sh
curl -fsSL ${PUBLIC_URL}/api/install/kiozc-agent.sh | sh              # Linux, macOS (como o usuário da área de trabalho)
irm ${PUBLIC_URL}/api/install/kiozc-agent.ps1 | iex                  # Windows PowerShell
```

O script escolhe o build do computador, confere o SHA-256 e roda `kiozc-agent install --api ${PUBLIC_URL}`. Daí em
diante o agente se atualiza sozinho.

## Sem GitHub

Tudo o que o workflow faz também roda à mão: `REGISTRY=<registro> VERSION=1.4.0 docker buildx bake -f
docker-bake.hcl --push release`, `ZC_RELEASE_KEYS=<pub> ./tools/kiozc-agent/build.sh 1.4.0`, depois escreva o
manifesto (imagens de `docker buildx imagetools inspect`, binários de `tools/kiozc-agent/dist/binaries-1.4.0.json`).
Os binários podem ficar em qualquer servidor web: dê URLs absolutas no manifesto, ou relativas mais a configuração da
plataforma `agents.releaseBaseUrl`.

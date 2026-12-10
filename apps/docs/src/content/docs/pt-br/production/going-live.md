---
title: Publicando em um domínio
description: DNS, o endereço público e HTTPS — as únicas coisas que mudam entre uma instalação na rede local e uma pública.
---

Nada no código muda entre uma instalação na rede local e uma pública — só o DNS e dois valores.

1. **DNS**: `zc8.exemplo.edu.br` → a máquina (instalação em uma máquina) ou o ingress (Kubernetes).
2. **O endereço público**:
   - uma máquina: `PUBLIC_URL=https://zc8.exemplo.edu.br` e `SITE_ADDRESS=zc8.exemplo.edu.br` no `.env`;
   - Kubernetes: `publicUrl` e `ingress.host` nos values.
3. **Portas 80 e 443** acessíveis para o Let's Encrypt; o Caddy (uma máquina) ou o cert-manager
   (Kubernetes) obtém o certificado.

Tudo segue o endereço público: a URL base e as origens confiáveis do login, cookies Secure, links nos
e-mails, o emissor do token do NATS, a conexão ao vivo do navegador em `wss://<host>/nats`, os links de
compartilhamento de câmeras e estas docs em `https://<host>/docs`. A imagem web encontra a API na própria
origem (`/api`), então uma imagem serve qualquer domínio.

## Organizações com domínio próprio

Uma organização pode usar o próprio domínio (white label): ela verifica o domínio na sua administração, e o
edge serve os mesmos caminhos nele, com `/` abrindo a página inicial daquela organização. Em uma máquina,
`infra/edge/Caddyfile.example` mostra certificados sob demanda para domínios verificados.

## Checklist

- [ ] `https://<host>/` abre, certificado válido
- [ ] o login funciona e a sessão sobrevive a um recarregamento (cookies são Secure em HTTPS)
- [ ] os dados ao vivo atualizam (o WebSocket `/nats` do navegador conecta)
- [ ] um e-mail de convite chega com link para `https://<host>/...`
- [ ] `https://<host>/docs` abre estas docs

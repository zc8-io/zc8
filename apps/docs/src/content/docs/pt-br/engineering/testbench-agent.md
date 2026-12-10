---
title: "Agente da bancada de motores"
description: "O agente que liga uma bancada de teste de motores ao zc8."
---

Situação: **planejado, não construído.** Ainda não temos acesso aos PCs das bancadas; tudo abaixo é o
projeto a construir e validar em uma bancada real. O lado do servidor com que ele conversa já existe.

## O que o PC da bancada precisa fazer

Um teste em uma das 12 bancadas dura até ~600 h, com muitos canais em taxas variadas (pressões e torque
rápidos, temperaturas lentas). O PC da bancada (quase sempre Beckhoff / TwinCAT) precisa:

1. ler os canais da bancada enquanto um teste roda,
2. nunca perder dados quando a rede cai (um teste de 600 h vai passar por quedas),
3. transmitir ao vivo para a plataforma quando puder, e alcançar o atraso quando não pôde,
4. avisar a plataforma quando um teste começa e termina (e com qual motor e quais parâmetros).

Os dados CAN do próprio motor **não** passam pelo PC da bancada: uma OBU zc2x (ESP32) no motor os
transmite pelo NATS exatamente como nos carros (firmware existente), e fica ligada à bancada como seu
dispositivo "monitor CAN". O app Race continua sendo a ferramenta do carro; o app da bancada lê a mesma tabela.

## `tools/bench-agent` (Go, um binário estático para Windows, como o `tools/kiozc-agent`)

```
TwinCAT (ADS)  ─┐                                  ┌─▶ NATS ingest.{org}.{device}   (ao vivo, token de dispositivo zd1_)
CSV / logging   ├─▶ mapa de canais ─▶ fila em disco ┤
export files   ─┘   (do zc8)         (bbolt/arquivos,└─▶ serviço de upload (arquivos em lote, recuperação depois de quedas)
                                      números de seq)
                        └─▶ mín/média/máx por segundo ─▶ mesmos caminhos, sensor types com sufixo / banco bench_1s
início/fim do teste ────────────────────────────────▶ POST /api/testbench/agent/runs/start|stop  (token de dispositivo)
```

### Lendo a bancada
- **ADS** (o protocolo AMS/ADS documentado da Beckhoff, sobre TCP 48898, rota local no PC): ler os
  símbolos do PLC listados no mapa de canais usando *device notifications* (o PLC envia a cada mudança/ciclo),
  então o agente segue a própria taxa de amostragem do PLC. Preferido.
- **Arquivos**: observar a pasta onde o TwinCAT (Scope / logging / o software da bancada) grava exportações
  CSV — para bancadas onde o ADS não é alcançável, e para preencher um teste gravado sem rede.
- Se os PCs tiverem as licenças: TwinCAT IoT (TF6701, MQTT) ou OPC UA (TF6100) podem substituir o ADS
  sem mudar nada depois.
- Nunca escreve no PLC: nenhum controle a partir da plataforma (fronteira de segurança).

### Mapa de canais (mantido no zc8, baixado pelo agente)
Por bancada: símbolo do PLC (ou coluna do CSV) → `sensor_type`, unidade, escala/offset, taxa de amostragem.
Editado no app da bancada; o agente o relê ao iniciar e quando muda. Ninguém edita arquivos no PC.

### Guardar e encaminhar
Toda amostra vai primeiro para uma fila local em disco, com um número de sequência por dispositivo. O envio
ao vivo lê da fila; uma queda só a faz crescer. O KV `GAPS` da plataforma + `GET /api/devices/{id}/gaps`
já registram os intervalos de sequência faltantes; o agente os reenvia pelo serviço de upload.

### Volume
Exemplo: 200 canais × 100 Hz × 600 h ≈ 43 bilhões de pontos por teste. Por isso:
- as bancadas escrevem no **próprio InfluxDB** (um serviço `output.influxdb3` roteado para os dispositivos
  das bancadas; lido de volta pelo roteamento de leitura — construído),
- o agente também envia **resumos de mín/média/máx por segundo**, então um gráfico de 600 h lê ~2 milhões
  de linhas em vez de bilhões (os gráficos de teste já agregam no servidor; passam a usar os resumos
  quando existirem),
- a retenção dos dados brutos é uma decisão de política (em aberto): guardar para sempre, ou N dias depois do teste.

### Início / fim do teste
O início/fim de teste do software da bancada (uma variável do PLC ou a ação do operador no PC) faz o
agente chamar:

```
POST /api/testbench/agent/runs/start   Authorization: Bearer zd1_{device}_{secret}
{ "name": "...", "procedure": "endurance",
  "engine": { "manufacturer": "...", "model": "...", "serial": "..." },
  "benchParams": { ... }, "ambient": { ... } }
POST /api/testbench/agent/runs/stop    { "status": "completed" | "aborted" }
```

O dispositivo precisa ser o dispositivo "bench" da bancada. Um motor desconhecido é criado no time da bancada.

## Perguntas em aberto (precisam do PC da bancada)
1. TwinCAT 2 ou 3; o ADS é alcançável localmente; quais licenças (IoT/MQTT, OPC UA)?
2. A lista de símbolos do PLC (ou um arquivo de exportação de exemplo) e as taxas reais por canal.
3. O PC fica online durante os testes, ou quase sempre offline (uploads de recuperação como caminho normal)?
4. Retenção dos dados brutos.
5. Como o software da bancada sinaliza início/fim do teste (variável do PLC, arquivo, operador).

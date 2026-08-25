# webhook-relay

Um relay de webhooks em TypeScript: recebe eventos HTTP, **verifica a assinatura
HMAC-SHA256 sobre o corpo cru**, responde `202` na hora, e só então transforma e
reencaminha para um ou mais destinos — com fila persistente em disco, retry com
backoff exponencial e jitter, e fila morta para o que não teve jeito.

O ponto do projeto é resolver as quatro formas de um relay ingênuo perder evento:
esperar o destino antes de responder, guardar a fila só em memória, retentar em
intervalo fixo, e entregar duas vezes o que chegou duas vezes.

## Fluxo

```
                  corpo cru (bytes)
                         |
  emissor  ──POST──►  [ /webhook ]
                         |
                         ├─ 1. lê o corpo CRU (Buffer, sem reparse)
                         ├─ 2. verifica HMAC-SHA256 + timestamp
                         │      falha → 401 (invalid/missing) | 408 (expired)
                         ├─ 3. extrai eventId / eventType
                         ├─ 4. eventId já visto? → 202 {"status":"duplicate"}
                         ├─ 5. roteia por tipo → N destinos
                         ├─ 6. grava N itens em queue.jsonl (append de 1 linha)
                         │
                         └─►  202 {"status":"accepted"}   ◄── responde AQUI
                                                              (não espera entrega)
        ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─
                     worker em segundo plano (setInterval)

   queue.jsonl ──► itens vencidos ──► transforma ──► POST no destino
                        ▲                                 |
                        │                          2xx ───┴─► delivered
                        │                                 |
                        └── retry: agora + base·fator^n·(1−jitter·rand)
                                                          |
                                       tentativas esgotadas└─► dead.jsonl
```

## O que tem aqui

| Arquivo | Papel |
| --- | --- |
| `src/index.ts` | CLI: sobe o servidor, subcomando `sign`, desligamento limpo |
| `src/server.ts` | Servidor `node:http`, leitura do corpo cru, worker de entrega |
| `src/signature.ts` | HMAC-SHA256, `timingSafeEqual`, janela de timestamp |
| `src/queue.ts` | Fila persistente JSONL, idempotência, fila morta, compactação |
| `src/retry.ts` | Backoff exponencial com jitter e teto de tentativas |
| `src/transform.ts` | Mapa declarativo de campos, notação de ponto, `passthrough`/`drop` |
| `src/router.ts` | Roteamento por tipo de evento, com curinga de prefixo |
| `src/metrics.ts` | Contadores e retrato em JSON ou formato Prometheus |
| `src/config.ts` | Carga, mesclagem e validação da configuração |
| `src/types.ts` | Tipos centrais — o contrato entre os módulos |
| `config/relay.example.json` | Configuração de exemplo, com 3 destinos e 3 rotas |
| `tests/` | 78 testes, todos com servidores HTTP locais |

## Instalação

Requer Node 20 ou mais novo (desenvolvido e testado no **v22.22.2**).

```bash
git clone <url-do-repositorio>
cd webhook-relay
npm install
```

## Como rodar

```bash
cp config/relay.example.json config/relay.json
cp .env.example .env          # e troque o RELAY_SECRET

npm run dev                   # desenvolvimento, com recarga (tsx watch)
npm run build && npm start    # produção, a partir de dist/
npm test                      # suíte completa
npm run typecheck             # tsc --noEmit, modo strict
```

Endpoints:

| Método | Caminho | Resposta |
| --- | --- | --- |
| `POST` | `/webhook` | `202` aceito/duplicado, `401` assinatura, `408` expirada, `413` grande demais |
| `GET` | `/healthz` | `{"status":"ok","uptimeSeconds":N}` |
| `GET` | `/metrics` | contadores em JSON (`?format=prometheus` para texto) |
| `GET` | `/dead` | itens da fila morta |

## Configuração

A configuração é um JSON só. O ambiente vence sobre o arquivo para segredo,
host, porta e diretório de dados — o segredo não deveria viver num arquivo
versionado.

| Chave | Significado |
| --- | --- |
| `server.webhookPath` | caminho do endpoint de ingestão |
| `server.maxBodyBytes` | teto do corpo aceito; acima disso, `413` |
| `signature.toleranceSeconds` | janela do timestamp, contra replay |
| `eventIdPath` / `eventTypePath` | onde achar id e tipo no corpo (notação de ponto) |
| `dataDir` | onde ficam `queue.jsonl` e `dead.jsonl` |
| `retry` | `maxAttempts`, `baseMs`, `factor`, `maxMs`, `jitter` |
| `destinations` | URL, método, headers, timeout e transformação de cada destino |
| `routes` | lista ordenada; a **primeira** que casa vence |

Um destino declara sua própria transformação:

```json
{
  "crm": {
    "url": "http://127.0.0.1:9101/inbound",
    "transform": {
      "fields": {
        "id": "external_id",
        "data.user.email": "contact.email",
        "data.user.name": "contact.full_name"
      },
      "constants": { "source": "webhook-relay" }
    }
  }
}
```

A ordem de aplicação é fixa: `passthrough` copia a base, `fields` mapeia,
`constants` sobrescreve, `drop` remove por último — dá para copiar tudo e apagar
só o que não pode sair.

Rotas usam `*` como curinga total e `prefixo.*` como curinga de sufixo. Uma rota
citando um destino inexistente faz o processo recusar a subir, em vez de falhar
na entrega horas depois.

## Exemplo de uso

Tudo abaixo foi executado de verdade, contra três destinos locais: `crm` (9101)
e `auditoria` (9102) respondendo `200`, e `faturamento` (9103) respondendo
sempre `500` para exercitar a fila morta. O `retry` da demonstração foi encurtado
para `maxAttempts: 3, baseMs: 200`.

Subindo o relay:

```console
$ RELAY_SECRET=segredo-de-demonstracao node dist/index.js --config relay.json
webhook-relay escutando em http://127.0.0.1:8787/webhook
fila em .../data | destinos: crm, auditoria, faturamento
```

Assinando um corpo com o subcomando embutido:

```console
$ node dist/index.js sign --secret segredo-de-demonstracao --body "$BODY"
x-relay-timestamp: 1787633800
x-relay-signature: sha256=67d58fdf97457324d6ade195b77416108b7496cb04facc36fa38770a3c891d19
```

Enviando um evento assinado. Note o `tempo_total`: o `202` sai em **7 ms**,
e o evento abre dois itens de fila (rota `user.created` → `crm` + `auditoria`):

```console
$ curl -s -w '\n[HTTP %{http_code}] tempo_total=%{time_total}s\n' \
    -X POST http://127.0.0.1:8787/webhook \
    -H "x-relay-timestamp: $TS" -H "x-relay-signature: $SIG" -d "$BODY"
{"status":"accepted","eventId":"evt_001","queued":2}
[HTTP 202] tempo_total=0.007066s
```

O mesmo evento de novo — idempotência por id:

```console
{"status":"duplicate","eventId":"evt_001","queued":0}
[HTTP 202]
```

Os quatro casos de assinatura:

```console
### assinatura inválida (segredo errado)
{"error":"assinatura recusada","reason":"invalid"}
[HTTP 401]

### sem os headers de assinatura
{"error":"assinatura recusada","reason":"missing"}
[HTTP 401]

### timestamp de 1 hora atrás, assinatura correta (replay)
{"error":"assinatura recusada","reason":"expired"}
[HTTP 408]
```

O que os destinos de fato receberam — a transformação declarativa em ação. O
`crm` recebeu os campos remapeados e a constante; a `auditoria` recebeu o payload
inteiro **sem o e-mail** (`drop`) e com `redacted: true`:

```console
[crm] POST /inbound -> 200 | {"external_id":"evt_001","contact":{"email":"ana@exemplo.com","full_name":"Ana Lima","attributes":{"plan":"pro"}},"source":"webhook-relay"}
[auditoria] POST /log -> 200 | {"id":"evt_001","type":"user.created","data":{"user":{"name":"Ana Lima"},"plan":"pro"},"redacted":true}
```

Um evento `invoice.paid` roteado para o destino que só responde `500`, três
tentativas e a fila morta:

```console
[faturamento] POST /billing -> 500 | {"invoice":{"event_id":"evt_002","amount":24900,"currency":"BRL"}}
[faturamento] POST /billing -> 500 | {"invoice":{"event_id":"evt_002","amount":24900,"currency":"BRL"}}
[faturamento] POST /billing -> 500 | {"invoice":{"event_id":"evt_002","amount":24900,"currency":"BRL"}}

$ curl -s http://127.0.0.1:8787/dead
[
  {
    "eventId": "evt_002",
    "destination": "faturamento",
    "attempts": 3,
    "status": "dead",
    "lastError": "HTTP 500"
  }
]
```

Métricas ao fim da sessão (6 recebidos: 1 aceito + 1 duplicado + 3 recusados por
assinatura + 1 fatura; 2 entregues; 1 morto):

```console
$ curl -s http://127.0.0.1:8787/metrics
{
  "received": 6,
  "accepted": 2,
  "duplicates": 1,
  "rejected": 3,
  "delivered": 2,
  "failed": 3,
  "queued": 0,
  "dead": 1,
  "uptimeSeconds": 32
}
```

Derrubando e subindo o processo de novo, no mesmo `dataDir`. Os contadores de
processo zeram, mas o estado da fila é relido do disco — `delivered: 2` e
`dead: 1` sobrevivem:

```console
$ curl -s http://127.0.0.1:8787/metrics
{
  "received": 0,
  "accepted": 0,
  "duplicates": 0,
  "rejected": 0,
  "delivered": 2,
  "failed": 0,
  "queued": 0,
  "dead": 1,
  "uptimeSeconds": 2
}
```

E a idempotência também sobrevive ao reinício — o `evt_001` reenviado depois de
o processo ter sido reiniciado continua sendo reconhecido como repetido:

```console
{"status":"duplicate","eventId":"evt_001","queued":0}
[HTTP 202]
```

Formato Prometheus, para raspagem:

```console
$ curl -s "http://127.0.0.1:8787/metrics?format=prometheus"
relay_received 1
relay_accepted 0
relay_duplicates 1
relay_rejected 0
relay_delivered 2
relay_failed 0
relay_queued 0
relay_dead 1
relay_uptimeSeconds 8
```

## Por que a assinatura usa o corpo cru

Esse é o erro mais comum em quem implementa verificação de webhook, e ele falha
de um jeito traiçoeiro: funciona nos testes e quebra em produção.

O emissor calcula o HMAC sobre uma **sequência exata de bytes** — os bytes que
ele colocou no corpo da requisição. Se você faz `JSON.parse` do corpo e depois
`JSON.stringify` para recalcular a assinatura, você não está mais assinando
aqueles bytes; está assinando a serialização que o **seu** runtime produz. As
duas raramente coincidem:

- **Espaçamento.** `{"a": 1}` e `{"a":1}` são o mesmo objeto e bytes diferentes.
- **Ordem das chaves.** O JSON do emissor pode vir em qualquer ordem; a sua
  reserialização usa a ordem de inserção do parse.
- **Escapes Unicode.** `"é"` e `"é"` parseiam para a mesma string, e o
  `JSON.stringify` do Node emite a segunda forma. Bytes diferentes.
- **Números.** `1.0`, `1e0` e `1` parseiam para o mesmo `Number`, e voltam todos
  como `1`.

Qualquer uma dessas diferenças muda o HMAC por inteiro. Por isso `readRawBody`
devolve um `Buffer`, esse `Buffer` vai direto para `createHmac`, e o
`JSON.parse` só acontece **depois** de a assinatura ter sido aceita — em
`src/server.ts` o parse está deliberadamente abaixo da verificação.

Há um teste que fixa exatamente isso: dois corpos com JSON semanticamente
equivalente mas bytes diferentes produzem assinaturas diferentes
(`tests/signature.test.ts`).

Dois detalhes que acompanham:

- **`timingSafeEqual`.** Comparar assinaturas com `===` vaza, pelo tempo de
  execução, quantos bytes iniciais bateram — o suficiente para forjar uma
  assinatura byte a byte. A comparação aqui é de tempo constante, com a checagem
  de tamanho feita antes (o tamanho já é público no formato do header).
- **Timestamp na string assinada.** O que se assina é `<timestamp>.<corpo>`, não
  só o corpo. Sem isso, uma requisição válida capturada pode ser reenviada para
  sempre. O timestamp é validado **antes** do HMAC, para que um replay legítimo
  porém velho seja recusado como `expired` e não como válido.

## Fila, retry e fila morta

**A fila é um log JSONL append-only.** Cada transição de estado anexa uma linha
com o item inteiro; na releitura, o último registro de cada `id` vence. Isso dá
durabilidade sem banco de dados e sem escrita no meio do arquivo: um `append` de
uma linha é atômico o bastante para o caso de uso, e uma linha truncada por uma
queda no meio da escrita é simplesmente descartada na releitura, sem derrubar o
processo. `compact()` reescreve o log só com o estado final, via arquivo
temporário e `rename`.

> `node:sqlite` **existe** neste Node (v22.22.2) e expõe `DatabaseSync` e
> `StatementSync`, mas ainda emite `ExperimentalWarning`. O JSONL foi escolhido
> por ser inspecionável com `cat` e não depender de uma API instável.

**Idempotência** vive na mesma estrutura: todo `eventId` aceito entra num
conjunto que é reconstruído junto com a fila. Um evento repetido é barrado em
`enqueue`, antes de qualquer entrega, e a resposta é `202 {"status":"duplicate"}`
— e não um erro, porque para o emissor a entrega de fato já aconteceu. Quando o
corpo não traz id, o SHA-256 do corpo cru serve de chave.

**O backoff é exponencial com teto e jitter:**

```
atraso(n) = min(baseMs · fator^(n−1), maxMs) · (1 − jitter · random())
```

Com o padrão (`baseMs: 1000, fator: 2, maxMs: 60000`), os atrasos base são
1s, 2s, 4s, 8s… até parar em 60s. O jitter subtrai uma fração aleatória: sem ele,
mil eventos que falharam juntos por causa de uma queda do destino voltam todos
juntos no mesmo instante e derrubam o destino de novo assim que ele levanta — o
*thundering herd*. A função de aleatoriedade é injetável, o que deixa o teste de
backoff determinístico em vez de flaky.

**A fila morta** recebe o item quando `attempts` chega em `maxAttempts`. O item
continua no log principal marcado como `dead` e uma cópia vai para `dead.jsonl`,
que é o arquivo que uma pessoa lê para reprocessar à mão. O `lastError` guarda o
motivo da última falha (`HTTP 500`, timeout, conexão recusada).

## Testes

São **78 testes** em 7 arquivos. Nenhum toca a rede externa: os testes ponta a
ponta sobem servidores `node:http` de verdade em `127.0.0.1`, numa porta sorteada
pelo sistema, representando tanto o emissor quanto o destino do reencaminhamento.
O destino falso sabe atrasar a resposta, devolver o código que você quiser e
falhar as próximas *N* requisições — é assim que o retry e a fila morta são
testados sem esperar minutos nem depender de ninguém.

```console
$ npm test

> webhook-relay@1.0.0 test
> vitest run


 RUN  v4.1.11 /home/claude/repos2/webhook-relay


 Test Files  7 passed (7)
      Tests  78 passed (78)
   Start at  04:58:08
   Duration  6.14s (transform 349ms, setup 0ms, import 589ms, tests 4.55s, environment 1ms)
```

Cobertura por área:

| Arquivo | Testes | O que fixa |
| --- | --- | --- |
| `signature.test.ts` | 11 | válida, inválida, ausente, expirada, futura, malformada, bytes vs. JSON equivalente |
| `queue.test.ts` | 10 | persistência, releitura após reinício, linha corrompida, idempotência, compactação |
| `retry.test.ts` | 8 | crescimento exponencial, teto `maxMs`, faixa do jitter, transição para a fila morta |
| `transform.test.ts` | 10 | mapeamento aninhado, constantes, `passthrough`/`drop`, arrays, não-mutação |
| `router.test.ts` | 9 | exato antes do curinga, prefixo, ordem do arquivo, destinos repetidos |
| `config.test.ts` | 8 | padrões, precedência do ambiente, rota órfã, faixas inválidas |
| `server.test.ts` | 22 | `202` rápido com destino lento, os 4 casos de HMAC, `413`, fan-out, retry e fila morta ponta a ponta, métricas |

O teste do `202` merece nota: ele põe o destino falso para demorar 800 ms e
verifica que a resposta ao emissor sai em menos de 300 ms **e** que o destino
ainda não recebeu nada — depois espera a entrega acontecer em segundo plano. É a
razão de existir do projeto, então está fixada por asserção e não por comentário.

## Status de verificação

Tudo abaixo foi executado nesta máquina (Node v22.22.2, npm 10.9.7):

| Item | Status |
| --- | --- |
| `npm install` | funciona |
| `npm run typecheck` | passa, sem erros (TypeScript 7.0.2, `strict`) |
| `npm test` | 78/78 passam em 6,14 s |
| `npm run build` | gera `dist/` com `.js`, `.d.ts` e sourcemaps |
| Execução ponta a ponta | verificada: relay + 3 destinos locais, saídas reais acima |
| Reinício sem perder evento | verificado: fila e idempotência relidas do disco |
| Fila morta | verificada: 3 tentativas contra um destino `500`, item em `dead.jsonl` |
| Rede externa nos testes | nenhuma; só `127.0.0.1` em portas sorteadas |

Não verificado: comportamento sob carga real (nenhum teste de carga foi feito),
e `node:sqlite` como backend alternativo da fila — a API foi confirmada como
existente, mas não foi implementada nem exercitada.

## Licença

[MIT](LICENSE)

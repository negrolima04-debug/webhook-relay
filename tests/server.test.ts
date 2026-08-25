import { afterEach, describe, expect, it } from 'vitest';
import { createRelay, type Relay } from '../src/server.js';
import { makeTempDir, postWebhook, signHeaders, startFakeDestination, testConfig, TEST_SECRET } from './helpers.js';
import type { FakeDestination } from './helpers.js';

const encerramentos: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (encerramentos.length > 0) await encerramentos.pop()?.();
});

/**
 * Sobe um relay real e um destino real, ambos em 127.0.0.1.
 * Nada aqui sai da máquina.
 */
async function montar(options: {
  routes?: Array<{ match: string; destinations: string[] }>;
  transform?: Record<string, unknown>;
  retry?: Record<string, unknown>;
  autoWorker?: boolean;
  extraDestination?: boolean;
}): Promise<{ relay: Relay; base: string; destino: FakeDestination; segundo?: FakeDestination }> {
  const destino = await startFakeDestination();
  encerramentos.push(() => destino.close());

  let segundo: FakeDestination | undefined;
  if (options.extraDestination) {
    segundo = await startFakeDestination();
    encerramentos.push(() => segundo!.close());
  }

  const { dir, cleanup } = makeTempDir('relay-e2e-');
  encerramentos.push(cleanup);

  const destinations: Record<string, unknown> = {
    principal: { url: destino.url, timeoutMs: 2000, transform: options.transform },
  };
  if (segundo) destinations.secundario = { url: segundo.url, timeoutMs: 2000 };

  const config = testConfig({
    dataDir: dir,
    destinations,
    routes: options.routes ?? [{ match: '*', destinations: ['principal'] }],
    ...(options.retry ? { retry: options.retry } : {}),
  });

  const relay = createRelay(config);
  const port = await relay.listen();
  encerramentos.push(() => relay.close());
  if (options.autoWorker === false) relay.worker.stop();

  return { relay, base: `http://127.0.0.1:${port}`, destino, segundo };
}

/**
 * Espera até a condição valer ou estourar o prazo.
 *
 * Aceita condição síncrona ou assíncrona; testar por polling em vez de dormir
 * um tempo fixo evita tanto o teste lento quanto o teste instável.
 */
async function esperar(condicao: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const limite = Date.now() + timeoutMs;
  while (Date.now() < limite) {
    if (await condicao()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condição não foi satisfeita a tempo');
}

describe('endpoint de ingestão', () => {
  it('aceita um webhook assinado e responde 202', async () => {
    const { base } = await montar({ autoWorker: false });
    const body = JSON.stringify({ id: 'evt_1', type: 'user.created' });
    const res = await postWebhook(base, body, signHeaders(body));
    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ status: 'accepted', eventId: 'evt_1', queued: 1 });
  });

  it('responde 202 rápido mesmo com o destino lento — não espera a entrega', async () => {
    const { base, destino } = await montar({});
    destino.setDelay(800);

    const body = JSON.stringify({ id: 'evt_lento', type: 'user.created' });
    const inicio = Date.now();
    const res = await postWebhook(base, body, signHeaders(body));
    const decorrido = Date.now() - inicio;

    expect(res.status).toBe(202);
    // O destino leva 800ms; a resposta ao emissor tem que sair muito antes disso.
    expect(decorrido).toBeLessThan(300);
    expect(destino.requests).toHaveLength(0);

    // E a entrega acontece depois, em segundo plano.
    await esperar(() => destino.requests.length === 1, 5000);
  });

  it('recusa assinatura inválida com 401', async () => {
    const { base } = await montar({ autoWorker: false });
    const body = JSON.stringify({ id: 'evt_x', type: 'a' });
    const headers = signHeaders(body, 'segredo-errado');
    const res = await postWebhook(base, body, headers);
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ reason: 'invalid' });
  });

  it('recusa requisição sem assinatura com 401', async () => {
    const { base } = await montar({ autoWorker: false });
    const body = JSON.stringify({ id: 'evt_x', type: 'a' });
    const res = await postWebhook(base, body, { 'content-type': 'application/json' });
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ reason: 'missing' });
  });

  it('recusa assinatura expirada com 408 (proteção contra replay)', async () => {
    const { base } = await montar({ autoWorker: false });
    const body = JSON.stringify({ id: 'evt_velho', type: 'a' });
    const antigo = Math.floor(Date.now() / 1000) - 4000;
    const res = await postWebhook(base, body, signHeaders(body, TEST_SECRET, antigo));
    expect(res.status).toBe(408);
    expect(res.json).toMatchObject({ reason: 'expired' });
  });

  it('recusa corpo que não é JSON válido', async () => {
    const { base } = await montar({ autoWorker: false });
    const body = 'não sou json';
    const res = await postWebhook(base, body, signHeaders(body));
    expect(res.status).toBe(400);
  });

  it('recusa corpo acima do limite com 413', async () => {
    const { base } = await montar({ autoWorker: false });
    const body = JSON.stringify({ id: 'grande', type: 'a', lixo: 'x'.repeat(100_000) });
    const res = await postWebhook(base, body, signHeaders(body));
    expect(res.status).toBe(413);
  });

  it('responde 404 e 405 nos casos errados', async () => {
    const { base } = await montar({ autoWorker: false });
    const inexistente = await fetch(`${base}/nao-existe`);
    expect(inexistente.status).toBe(404);
    const metodoErrado = await fetch(`${base}/webhook`, { method: 'GET' });
    expect(metodoErrado.status).toBe(405);
  });
});

describe('idempotência ponta a ponta', () => {
  it('o mesmo evento enviado duas vezes é entregue uma só', async () => {
    const { base, destino } = await montar({});
    const body = JSON.stringify({ id: 'evt_repetido', type: 'user.created' });
    const headers = signHeaders(body);

    const primeira = await postWebhook(base, body, headers);
    const segunda = await postWebhook(base, body, headers);

    expect(primeira.json).toMatchObject({ status: 'accepted', queued: 1 });
    expect(segunda.status).toBe(202);
    expect(segunda.json).toMatchObject({ status: 'duplicate', queued: 0 });

    await esperar(() => destino.requests.length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(destino.requests).toHaveLength(1);
  });

  it('a idempotência sobrevive ao reinício do processo', async () => {
    const { dir, cleanup } = makeTempDir('relay-idem-restart-');
    encerramentos.push(cleanup);
    const destino = await startFakeDestination();
    encerramentos.push(() => destino.close());

    const config = testConfig({
      dataDir: dir,
      destinations: { principal: { url: destino.url } },
      routes: [{ match: '*', destinations: ['principal'] }],
    });

    const primeiro = createRelay(config);
    const porta1 = await primeiro.listen();
    const body = JSON.stringify({ id: 'evt_persistente', type: 'a' });
    const headers = signHeaders(body);
    await postWebhook(`http://127.0.0.1:${porta1}`, body, headers);
    await esperar(() => destino.requests.length === 1);
    await primeiro.close();

    // Um processo novo, mesmo diretório de dados.
    const segundo = createRelay(config);
    const porta2 = await segundo.listen();
    encerramentos.push(() => segundo.close());
    const repetida = await postWebhook(`http://127.0.0.1:${porta2}`, body, headers);

    expect(repetida.json).toMatchObject({ status: 'duplicate' });
    await new Promise((r) => setTimeout(r, 150));
    expect(destino.requests).toHaveLength(1);
  });
});

describe('roteamento e transformação ponta a ponta', () => {
  it('entrega ao destino da rota com o payload transformado', async () => {
    const { base, destino } = await montar({
      transform: {
        fields: { id: 'external_id', 'data.user.email': 'contact.email' },
        constants: { source: 'webhook-relay' },
      },
    });

    const body = JSON.stringify({
      id: 'evt_transf',
      type: 'user.created',
      data: { user: { email: 'ana@exemplo.com', name: 'Ana' } },
    });
    await postWebhook(base, body, signHeaders(body));
    await esperar(() => destino.requests.length === 1);

    expect(destino.requests[0]!.body).toEqual({
      external_id: 'evt_transf',
      contact: { email: 'ana@exemplo.com' },
      source: 'webhook-relay',
    });
    expect(destino.requests[0]!.headers['x-relay-event-id']).toBe('evt_transf');
    expect(destino.requests[0]!.headers['x-relay-event-type']).toBe('user.created');
  });

  it('roteia tipos diferentes para destinos diferentes', async () => {
    const { base, destino, segundo } = await montar({
      extraDestination: true,
      routes: [
        { match: 'user.*', destinations: ['principal'] },
        { match: 'invoice.*', destinations: ['secundario'] },
      ],
    });

    const a = JSON.stringify({ id: 'evt_a', type: 'user.created' });
    const b = JSON.stringify({ id: 'evt_b', type: 'invoice.paid' });
    await postWebhook(base, a, signHeaders(a));
    await postWebhook(base, b, signHeaders(b));

    await esperar(() => destino.requests.length === 1 && segundo!.requests.length === 1);
    expect(destino.requests[0]!.headers['x-relay-event-id']).toBe('evt_a');
    expect(segundo!.requests[0]!.headers['x-relay-event-id']).toBe('evt_b');
  });

  it('uma rota com vários destinos abre um item por destino (fan-out)', async () => {
    const { base, destino, segundo } = await montar({
      extraDestination: true,
      routes: [{ match: '*', destinations: ['principal', 'secundario'] }],
    });

    const body = JSON.stringify({ id: 'evt_fanout', type: 'user.created' });
    const res = await postWebhook(base, body, signHeaders(body));
    expect(res.json.queued).toBe(2);

    await esperar(() => destino.requests.length === 1 && segundo!.requests.length === 1);
  });

  it('aceita e registra um evento sem rota, sem enfileirar nada', async () => {
    const { base, relay, destino } = await montar({
      routes: [{ match: 'invoice.*', destinations: ['principal'] }],
    });
    const body = JSON.stringify({ id: 'evt_sem_rota', type: 'user.created' });
    const res = await postWebhook(base, body, signHeaders(body));

    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ queued: 0 });
    expect(relay.queue.hasEvent('evt_sem_rota')).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(destino.requests).toHaveLength(0);
  });
});

describe('retry e fila morta ponta a ponta', () => {
  it('reentrega depois de falhas temporárias e o backoff cresce', async () => {
    const { base, relay, destino } = await montar({
      autoWorker: false,
      retry: { maxAttempts: 5, baseMs: 1000, factor: 2, maxMs: 60000, jitter: 0 },
    });
    destino.failNext(2);

    const body = JSON.stringify({ id: 'evt_retry', type: 'a' });
    await postWebhook(base, body, signHeaders(body));

    const item = relay.queue.pending()[0]!;
    const t0 = Date.now();

    await relay.worker.tick(t0);
    const depois1 = relay.queue.get(item.id)!;
    expect(depois1.status).toBe('pending');
    expect(depois1.attempts).toBe(1);
    const espera1 = depois1.nextAttemptAt - t0;

    const t1 = depois1.nextAttemptAt;
    await relay.worker.tick(t1);
    const depois2 = relay.queue.get(item.id)!;
    expect(depois2.attempts).toBe(2);
    const espera2 = depois2.nextAttemptAt - t1;

    // O atraso entre tentativas cresce exponencialmente.
    expect(espera1).toBe(1000);
    expect(espera2).toBe(2000);
    expect(espera2).toBeGreaterThan(espera1);

    // A terceira tentativa passa: o destino já parou de falhar.
    await relay.worker.tick(depois2.nextAttemptAt);
    expect(relay.queue.get(item.id)!.status).toBe('delivered');
    expect(destino.requests).toHaveLength(3);
    expect(relay.queue.stats()).toMatchObject({ queued: 0, delivered: 1, dead: 0 });
  });

  it('esgotadas as tentativas, o item vai para a fila morta', async () => {
    const { base, relay, destino } = await montar({
      autoWorker: false,
      retry: { maxAttempts: 3, baseMs: 10, factor: 2, maxMs: 100, jitter: 0 },
    });
    destino.setStatus(500);

    const body = JSON.stringify({ id: 'evt_morto', type: 'a' });
    await postWebhook(base, body, signHeaders(body));
    const item = relay.queue.pending()[0]!;

    let agora = Date.now();
    for (let i = 0; i < 3; i++) {
      await relay.worker.tick(agora);
      const atual = relay.queue.get(item.id)!;
      agora = Math.max(agora, atual.nextAttemptAt);
    }

    const final = relay.queue.get(item.id)!;
    expect(final.status).toBe('dead');
    expect(final.attempts).toBe(3);
    expect(final.lastError).toContain('500');
    expect(destino.requests).toHaveLength(3);

    const mortos = relay.queue.listDead();
    expect(mortos).toHaveLength(1);
    expect(mortos[0]!.eventId).toBe('evt_morto');

    // E o endpoint /dead mostra o mesmo.
    const res = await fetch(`${base}/dead`);
    const json = (await res.json()) as { items: unknown[] };
    expect(json.items).toHaveLength(1);
  });

  it('um destino que recusa a conexão também acaba na fila morta', async () => {
    const destino = await startFakeDestination();
    const urlMorta = destino.url;
    await destino.close(); // ninguém mais escuta nessa porta

    const { dir, cleanup } = makeTempDir('relay-conn-');
    encerramentos.push(cleanup);
    const config = testConfig({
      dataDir: dir,
      destinations: { principal: { url: urlMorta, timeoutMs: 500 } },
      routes: [{ match: '*', destinations: ['principal'] }],
      retry: { maxAttempts: 2, baseMs: 1, factor: 2, maxMs: 10, jitter: 0 },
    });
    const relay = createRelay(config);
    const porta = await relay.listen();
    encerramentos.push(() => relay.close());
    relay.worker.stop();

    const body = JSON.stringify({ id: 'evt_sem_destino', type: 'a' });
    await postWebhook(`http://127.0.0.1:${porta}`, body, signHeaders(body));
    const item = relay.queue.pending()[0]!;

    let agora = Date.now();
    for (let i = 0; i < 2; i++) {
      await relay.worker.tick(agora);
      agora = Math.max(agora, relay.queue.get(item.id)!.nextAttemptAt);
    }

    const final = relay.queue.get(item.id)!;
    expect(final.status).toBe('dead');
    expect(final.lastError).toBeTruthy();
  });

  it('a fila pendente sobrevive ao reinício e é entregue depois', async () => {
    const { dir, cleanup } = makeTempDir('relay-fila-restart-');
    encerramentos.push(cleanup);
    const destino = await startFakeDestination();
    encerramentos.push(() => destino.close());

    const config = testConfig({
      dataDir: dir,
      destinations: { principal: { url: destino.url } },
      routes: [{ match: '*', destinations: ['principal'] }],
    });

    // Primeiro processo: recebe mas não entrega (worker parado).
    const primeiro = createRelay(config);
    const porta1 = await primeiro.listen();
    primeiro.worker.stop();
    const body = JSON.stringify({ id: 'evt_sobrevive', type: 'a' });
    await postWebhook(`http://127.0.0.1:${porta1}`, body, signHeaders(body));
    expect(primeiro.queue.stats().queued).toBe(1);
    await primeiro.close();
    expect(destino.requests).toHaveLength(0);

    // Segundo processo: encontra o item pendente no disco e entrega.
    const segundo = createRelay(config);
    await segundo.listen();
    encerramentos.push(() => segundo.close());
    expect(segundo.queue.stats().queued).toBe(1);
    await esperar(() => destino.requests.length === 1);
  });
});

describe('saúde e métricas', () => {
  it('/healthz responde ok', async () => {
    const { base } = await montar({ autoWorker: false });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });
  });

  it('/metrics conta recebidos, aceitos, duplicados, recusados, em fila e entregues', async () => {
    const { base, destino } = await montar({});

    const bom = JSON.stringify({ id: 'evt_m1', type: 'a' });
    await postWebhook(base, bom, signHeaders(bom));
    await postWebhook(base, bom, signHeaders(bom)); // duplicado
    const ruim = JSON.stringify({ id: 'evt_m2', type: 'a' });
    await postWebhook(base, ruim, signHeaders(ruim, 'segredo-errado')); // recusado

    await esperar(() => destino.requests.length === 1);

    const metricas = (await (await fetch(`${base}/metrics`)).json()) as Record<string, number>;
    expect(metricas.received).toBe(3);
    expect(metricas.accepted).toBe(1);
    expect(metricas.duplicates).toBe(1);
    expect(metricas.rejected).toBe(1);
    expect(metricas.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('/metrics também sai em formato Prometheus', async () => {
    const { base } = await montar({ autoWorker: false });
    const texto = await (await fetch(`${base}/metrics?format=prometheus`)).text();
    expect(texto).toContain('relay_received ');
    expect(texto).toContain('relay_queued ');
    expect(texto).toContain('relay_dead ');
  });

  it('as métricas de fila e entrega refletem o estado real após a entrega', async () => {
    const { base, destino } = await montar({});
    const body = JSON.stringify({ id: 'evt_estado', type: 'a' });
    await postWebhook(base, body, signHeaders(body));
    await esperar(() => destino.requests.length === 1);
    await esperar(async () => {
      const m = (await (await fetch(`${base}/metrics`)).json()) as Record<string, number>;
      return m.delivered === 1 && m.queued === 0;
    });

    const m = (await (await fetch(`${base}/metrics`)).json()) as Record<string, number>;
    expect(m.delivered).toBe(1);
    expect(m.queued).toBe(0);
    expect(m.dead).toBe(0);
  });
});

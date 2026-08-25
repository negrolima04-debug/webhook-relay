import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { FileQueue, type NewItem } from './queue.js';
import { Metrics } from './metrics.js';
import { verifySignature } from './signature.js';
import { resolveDestinations } from './router.js';
import { applyTransform, getPath } from './transform.js';
import { nextAttempt } from './retry.js';
import type { QueueItem, RelayConfig } from './types.js';

/** Resultado de uma tentativa de entrega a um destino. */
export interface DeliveryResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/** Função de entrega; injetável para testar sem rede real. */
export type Deliverer = (item: QueueItem, config: RelayConfig) => Promise<DeliveryResult>;

/** Erro de corpo maior que o limite configurado. */
class BodyTooLargeError extends Error {}

/**
 * Lê o corpo cru da requisição, recusando acima do limite configurado.
 *
 * Passado o limite, os bytes seguintes são descartados em vez de o socket ser
 * cortado na hora: cortar no meio da escrita faz o cliente ver um erro de
 * socket em vez do 413, e aí o emissor não sabe por que foi recusado. O corte
 * só acontece se o cliente insistir muito além do limite.
 */
export function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let excedeu = false;
    const limiteAbsoluto = maxBytes * 10 + 1024;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        excedeu = true;
        chunks.length = 0;
        if (total > limiteAbsoluto) {
          rejectPromise(new BodyTooLargeError(`Corpo maior que ${maxBytes} bytes.`));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (excedeu) rejectPromise(new BodyTooLargeError(`Corpo maior que ${maxBytes} bytes.`));
      else resolvePromise(Buffer.concat(chunks));
    });
    req.on('error', rejectPromise);
  });
}

/**
 * Entrega padrão, por HTTP, com timeout por destino.
 *
 * A transformação é aplicada aqui, na hora do envio, e não na ingestão: assim
 * um ajuste no mapa de campos vale também para o que já está na fila.
 */
export const httpDeliverer: Deliverer = async (item, config) => {
  const destination = config.destinations[item.destination];
  if (!destination) return { ok: false, error: `Destino desconhecido: ${item.destination}` };

  const body = JSON.stringify(applyTransform(item.payload, destination.transform));
  const timeoutMs = destination.timeoutMs ?? 5000;

  try {
    const response = await fetch(destination.url, {
      method: destination.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-event-id': item.eventId,
        'x-relay-event-type': item.eventType,
        'x-relay-attempt': String(item.attempts + 1),
        ...(destination.headers ?? {}),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status };
    return { ok: false, status: response.status, error: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
};

/**
 * Laço de entrega em segundo plano.
 *
 * `tick` é público e independente do temporizador para que os testes controlem
 * o tempo em vez de esperar por ele.
 */
export class Worker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly queue: FileQueue,
    private readonly config: RelayConfig,
    private readonly metrics: Metrics,
    private readonly deliverer: Deliverer = httpDeliverer,
    private readonly rand: () => number = Math.random,
  ) {}

  /** Processa uma vez todos os itens vencidos. Devolve quantos foram tentados. */
  async tick(nowMs: number = Date.now()): Promise<number> {
    const due = this.queue.due(nowMs);
    for (const item of due) {
      const result = await this.deliverer(item, this.config);
      const attempts = item.attempts + 1;
      if (result.ok) {
        this.queue.markDelivered(item.id, attempts, nowMs);
        this.metrics.increment('delivered');
        continue;
      }
      this.metrics.increment('failed');
      const error = result.error ?? 'falha desconhecida';
      const decision = nextAttempt(attempts, this.config.retry, nowMs, this.rand);
      if (decision.action === 'retry') {
        this.queue.markRetry(item.id, attempts, decision.nextAttemptAt, error, nowMs);
      } else {
        this.queue.markDead(item.id, attempts, error, nowMs);
      }
    }
    return due.length;
  }

  /** Liga o temporizador. Ticks não se sobrepõem. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.tick()
        .catch(() => undefined)
        .finally(() => {
          this.running = false;
        });
    }, this.config.workerIntervalMs);
    this.timer.unref();
  }

  /** Desliga o temporizador. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** Handle devolvido por `createRelay`. */
export interface Relay {
  server: Server;
  queue: FileQueue;
  metrics: Metrics;
  worker: Worker;
  config: RelayConfig;
  listen(): Promise<number>;
  close(): Promise<void>;
  /** Endereço base (`http://host:porta`) depois de `listen`. */
  address(): string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

function stringOr(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

/** Monta o relay completo: servidor HTTP, fila, métricas e worker. */
export function createRelay(config: RelayConfig, deliverer: Deliverer = httpDeliverer): Relay {
  const queue = new FileQueue(config.dataDir);
  const metrics = new Metrics();
  const worker = new Worker(queue, config, metrics, deliverer);

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'erro interno' });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok', uptimeSeconds: metrics.snapshot(queue.stats()).uptimeSeconds });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/metrics') {
      if (url.searchParams.get('format') === 'prometheus') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(metrics.toPrometheus(queue.stats()));
        return;
      }
      sendJson(res, 200, metrics.snapshot(queue.stats()));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/dead') {
      sendJson(res, 200, { items: queue.listDead() });
      return;
    }

    if (url.pathname !== config.server.webhookPath) {
      sendJson(res, 404, { error: 'rota não encontrada' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'use POST' });
      return;
    }

    metrics.increment('received');

    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req, config.server.maxBodyBytes);
    } catch (error) {
      metrics.increment('rejected');
      const tooLarge = error instanceof BodyTooLargeError;
      sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'corpo grande demais' : 'falha ao ler o corpo' });
      return;
    }

    if (config.signature.enabled) {
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
      }
      const verdict = verifySignature(rawBody, headers, config.signature);
      if (!verdict.ok) {
        metrics.increment('rejected');
        const status = verdict.reason === 'expired' ? 408 : 401;
        sendJson(res, status, { error: 'assinatura recusada', reason: verdict.reason });
        return;
      }
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      metrics.increment('rejected');
      sendJson(res, 400, { error: 'corpo não é JSON válido' });
      return;
    }

    // Sem id no corpo, o hash do corpo cru serve de chave de idempotência:
    // reenvio idêntico continua sendo detectado como repetido.
    const fallbackId = createHash('sha256').update(rawBody).digest('hex').slice(0, 32);
    const eventId = stringOr(getPath(payload, config.eventIdPath), fallbackId);
    const eventType = stringOr(getPath(payload, config.eventTypePath), 'unknown');

    if (queue.hasEvent(eventId)) {
      metrics.increment('duplicates');
      sendJson(res, 202, { status: 'duplicate', eventId, queued: 0 });
      return;
    }

    const destinations = resolveDestinations(eventType, config.routes);
    if (destinations.length === 0) {
      queue.recordEvent(eventId);
      metrics.increment('accepted');
      sendJson(res, 202, { status: 'accepted', eventId, queued: 0, note: 'nenhuma rota casou' });
      return;
    }

    const news: NewItem[] = destinations.map((destination) => ({ eventId, eventType, destination, payload }));
    const created = queue.enqueue(news);
    metrics.increment('accepted');

    // 202 sai aqui, antes de qualquer entrega. O emissor não espera o destino.
    sendJson(res, 202, { status: 'accepted', eventId, queued: created.length });
  }

  return {
    server,
    queue,
    metrics,
    worker,
    config,
    listen(): Promise<number> {
      return new Promise((resolvePromise, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(config.server.port, config.server.host, () => {
          worker.start();
          resolvePromise((server.address() as AddressInfo).port);
        });
      });
    },
    close(): Promise<void> {
      worker.stop();
      return new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
    address(): string {
      const addr = server.address() as AddressInfo | null;
      if (!addr) return '';
      return `http://${config.server.host}:${addr.port}`;
    },
  };
}

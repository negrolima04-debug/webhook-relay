import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { formatSignatureHeader } from '../src/signature.js';
import { normalizeConfig } from '../src/config.js';
import type { RelayConfig } from '../src/types.js';

/** Uma requisição capturada por um destino de teste. */
export interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  rawBody: string;
  body: unknown;
}

/** Destino local: um servidor HTTP de verdade que grava o que recebe. */
export interface FakeDestination {
  url: string;
  requests: CapturedRequest[];
  /** Código devolvido nas próximas respostas. */
  setStatus(status: number): void;
  /** Atraso artificial antes de responder, em ms. */
  setDelay(ms: number): void;
  /** Falha as próximas `n` requisições com 500, depois volta a 200. */
  failNext(n: number): void;
  close(): Promise<void>;
}

/**
 * Sobe um servidor HTTP local para representar o destino do reencaminhamento.
 * Nenhum teste toca a rede externa: tudo acontece em 127.0.0.1 numa porta
 * sorteada pelo sistema.
 */
export async function startFakeDestination(): Promise<FakeDestination> {
  const requests: CapturedRequest[] = [];
  let status = 200;
  let delay = 0;
  let failures = 0;

  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown = null;
      try {
        parsed = rawBody.length > 0 ? JSON.parse(rawBody) : null;
      } catch {
        parsed = null;
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key] = Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
      }
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers, rawBody, body: parsed });

      const respond = (): void => {
        let code = status;
        if (failures > 0) {
          failures -= 1;
          code = 500;
        }
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: code < 300 }));
      };
      if (delay > 0) setTimeout(respond, delay);
      else respond();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/inbound`,
    requests,
    setStatus(next: number) {
      status = next;
    },
    setDelay(ms: number) {
      delay = ms;
    },
    failNext(n: number) {
      failures = n;
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Cria um diretório temporário isolado para a fila de um teste. */
export function makeTempDir(prefix = 'relay-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Segredo usado por toda a suíte. */
export const TEST_SECRET = 'segredo-de-teste-123';

/** Monta headers de assinatura válidos para um corpo cru. */
export function signHeaders(
  rawBody: string,
  secret: string = TEST_SECRET,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const timestamp = String(timestampSeconds);
  return {
    'content-type': 'application/json',
    'x-relay-timestamp': timestamp,
    'x-relay-signature': formatSignatureHeader(secret, timestamp, Buffer.from(rawBody, 'utf8')),
  };
}

/** Configuração de teste: portas efêmeras, backoff curto, fila em disco temporário. */
export function testConfig(overrides: Record<string, unknown> = {}): RelayConfig {
  return normalizeConfig(
    {
      server: { host: '127.0.0.1', port: 0, webhookPath: '/webhook', maxBodyBytes: 65536 },
      signature: {
        enabled: true,
        secret: TEST_SECRET,
        signatureHeader: 'x-relay-signature',
        timestampHeader: 'x-relay-timestamp',
        toleranceSeconds: 300,
      },
      retry: { maxAttempts: 3, baseMs: 5, factor: 2, maxMs: 100, jitter: 0 },
      workerIntervalMs: 10,
      ...overrides,
    },
    {},
  );
}

/** POST cru no relay, sem passar por nenhuma abstração de cliente. */
export async function postWebhook(
  base: string,
  rawBody: string,
  headers: Record<string, string>,
  path = '/webhook',
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers, body: rawBody });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : {} };
}

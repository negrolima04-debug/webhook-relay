import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_RETRY } from './retry.js';
import type { DestinationConfig, RelayConfig, RouteConfig } from './types.js';

/** Configuração base aplicada antes do arquivo do usuário. */
export const DEFAULT_CONFIG: RelayConfig = {
  server: { host: '127.0.0.1', port: 8787, webhookPath: '/webhook', maxBodyBytes: 1_048_576 },
  signature: {
    enabled: true,
    secret: '',
    signatureHeader: 'x-relay-signature',
    timestampHeader: 'x-relay-timestamp',
    toleranceSeconds: 300,
  },
  eventIdPath: 'id',
  eventTypePath: 'type',
  dataDir: './data',
  retry: DEFAULT_RETRY,
  workerIntervalMs: 250,
  destinations: {},
  routes: [],
};

/** Erro de configuração com mensagem legível para o operador. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertRoutes(value: unknown): RouteConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError('`routes` precisa ser uma lista.');
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new ConfigError(`routes[${index}] precisa ser um objeto.`);
    const { match, destinations } = entry;
    if (typeof match !== 'string' || match.length === 0) {
      throw new ConfigError(`routes[${index}].match precisa ser uma string não vazia.`);
    }
    if (!Array.isArray(destinations) || destinations.some((d) => typeof d !== 'string')) {
      throw new ConfigError(`routes[${index}].destinations precisa ser uma lista de strings.`);
    }
    return { match, destinations: destinations as string[] };
  });
}

function assertDestinations(value: unknown): Record<string, DestinationConfig> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigError('`destinations` precisa ser um objeto.');
  const out: Record<string, DestinationConfig> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!isRecord(raw)) throw new ConfigError(`destinations.${name} precisa ser um objeto.`);
    if (typeof raw.url !== 'string' || raw.url.length === 0) {
      throw new ConfigError(`destinations.${name}.url precisa ser uma string não vazia.`);
    }
    out[name] = raw as unknown as DestinationConfig;
  }
  return out;
}

/**
 * Mescla a configuração do usuário sobre a padrão e valida o resultado.
 *
 * A mesclagem é rasa por seção — sobrescrever `retry` parcialmente funciona,
 * mas cada seção é tratada como um bloco, sem fusão profunda surpresa.
 */
export function normalizeConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): RelayConfig {
  if (!isRecord(raw)) throw new ConfigError('A configuração precisa ser um objeto JSON.');

  const server = { ...DEFAULT_CONFIG.server, ...(isRecord(raw.server) ? raw.server : {}) };
  const signature = { ...DEFAULT_CONFIG.signature, ...(isRecord(raw.signature) ? raw.signature : {}) };
  const retry = { ...DEFAULT_CONFIG.retry, ...(isRecord(raw.retry) ? raw.retry : {}) };

  // O segredo nunca deveria viver no arquivo versionado; o ambiente vence.
  if (env.RELAY_SECRET) signature.secret = env.RELAY_SECRET;
  if (env.RELAY_PORT) server.port = Number(env.RELAY_PORT);
  if (env.RELAY_HOST) server.host = env.RELAY_HOST;

  const config: RelayConfig = {
    server,
    signature,
    eventIdPath: typeof raw.eventIdPath === 'string' ? raw.eventIdPath : DEFAULT_CONFIG.eventIdPath,
    eventTypePath: typeof raw.eventTypePath === 'string' ? raw.eventTypePath : DEFAULT_CONFIG.eventTypePath,
    dataDir: env.RELAY_DATA_DIR ?? (typeof raw.dataDir === 'string' ? raw.dataDir : DEFAULT_CONFIG.dataDir),
    retry,
    workerIntervalMs:
      typeof raw.workerIntervalMs === 'number' ? raw.workerIntervalMs : DEFAULT_CONFIG.workerIntervalMs,
    destinations: assertDestinations(raw.destinations),
    routes: assertRoutes(raw.routes),
  };

  if (!Number.isInteger(config.server.port) || config.server.port < 0 || config.server.port > 65535) {
    throw new ConfigError('`server.port` precisa ser um inteiro entre 0 e 65535.');
  }
  if (config.signature.enabled && config.signature.secret.length === 0) {
    throw new ConfigError('Assinatura habilitada sem segredo: defina `signature.secret` ou RELAY_SECRET.');
  }
  if (config.retry.maxAttempts < 1) throw new ConfigError('`retry.maxAttempts` precisa ser >= 1.');
  if (config.retry.factor < 1) throw new ConfigError('`retry.factor` precisa ser >= 1.');
  if (config.retry.jitter < 0 || config.retry.jitter > 1) {
    throw new ConfigError('`retry.jitter` precisa estar entre 0 e 1.');
  }

  // Uma rota apontando para um destino inexistente só falharia na entrega,
  // horas depois. É melhor recusar a subir.
  for (const route of config.routes) {
    for (const destination of route.destinations) {
      if (!config.destinations[destination]) {
        throw new ConfigError(`A rota "${route.match}" aponta para o destino desconhecido "${destination}".`);
      }
    }
  }

  return config;
}

/** Lê e valida um arquivo de configuração JSON. */
export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const absolute = resolve(path);
  let text: string;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch {
    throw new ConfigError(`Não consegui ler a configuração em ${absolute}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`JSON inválido em ${absolute}: ${(error as Error).message}`);
  }
  return normalizeConfig(parsed, env);
}

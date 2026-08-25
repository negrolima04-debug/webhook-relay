#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { loadConfig, ConfigError } from './config.js';
import { createRelay } from './server.js';
import { formatSignatureHeader } from './signature.js';

const USAGE = `webhook-relay — recebe, valida, transforma e reencaminha webhooks

Uso:
  webhook-relay [--config <arquivo>]
  webhook-relay sign --secret <segredo> --body <json>   assina um corpo e imprime os headers
  webhook-relay --help

Opções:
  --config <arquivo>   caminho do JSON de configuração (padrão: config/relay.json)
  --help               esta ajuda

Ambiente:
  RELAY_SECRET     segredo do HMAC; tem precedência sobre o arquivo
  RELAY_PORT       porta de escuta
  RELAY_HOST       endereço de escuta
  RELAY_DATA_DIR   diretório da fila persistente
`;

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1 || index === argv.length - 1) return undefined;
  return argv[index + 1];
}

/** Subcomando utilitário: assina um corpo e imprime os headers prontos para o curl. */
function runSign(argv: string[]): number {
  const secret = argValue(argv, '--secret') ?? process.env.RELAY_SECRET;
  const body = argValue(argv, '--body');
  if (!secret || !body) {
    process.stderr.write('sign exige --secret (ou RELAY_SECRET) e --body\n');
    return 2;
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = formatSignatureHeader(secret, timestamp, Buffer.from(body, 'utf8'));
  process.stdout.write(`x-relay-timestamp: ${timestamp}\nx-relay-signature: ${signature}\n`);
  return 0;
}

/** Ponto de entrada da CLI. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv[0] === 'sign') return runSign(argv);

  const configPath = argValue(argv, '--config') ?? process.env.RELAY_CONFIG ?? 'config/relay.json';

  try {
    const config = loadConfig(configPath);
    const relay = createRelay(config);
    const port = await relay.listen();
    process.stdout.write(
      `webhook-relay escutando em http://${config.server.host}:${port}${config.server.webhookPath}\n` +
        `fila em ${config.dataDir} | destinos: ${Object.keys(config.destinations).join(', ') || '(nenhum)'}\n`,
    );

    const shutdown = async (): Promise<void> => {
      process.stdout.write('\nencerrando...\n');
      await relay.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuração inválida: ${error.message}\n`);
      return 1;
    }
    process.stderr.write(`falha ao iniciar: ${(error as Error).message}\n`);
    return 1;
  }
}

// Só roda o servidor quando este arquivo é o processo principal, para que
// importá-lo num teste não suba nada sem querer.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  void main().then((code) => {
    if (code !== 0) process.exit(code);
  });
}

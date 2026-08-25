import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, DEFAULT_CONFIG, loadConfig, normalizeConfig } from '../src/config.js';
import { makeTempDir } from './helpers.js';

const minima = {
  signature: { secret: 's' },
  destinations: { crm: { url: 'http://127.0.0.1:1/x' } },
  routes: [{ match: '*', destinations: ['crm'] }],
};

describe('configuração', () => {
  it('aplica os padrões para o que foi omitido', () => {
    const config = normalizeConfig(minima, {});
    expect(config.server.port).toBe(DEFAULT_CONFIG.server.port);
    expect(config.retry.maxAttempts).toBe(DEFAULT_CONFIG.retry.maxAttempts);
    expect(config.eventIdPath).toBe('id');
  });

  it('o ambiente tem precedência sobre o arquivo para o segredo e a porta', () => {
    const config = normalizeConfig(minima, { RELAY_SECRET: 'do-ambiente', RELAY_PORT: '9999' });
    expect(config.signature.secret).toBe('do-ambiente');
    expect(config.server.port).toBe(9999);
  });

  it('recusa assinatura habilitada sem segredo', () => {
    expect(() => normalizeConfig({ ...minima, signature: { enabled: true, secret: '' } }, {})).toThrow(ConfigError);
  });

  it('recusa rota apontando para destino inexistente', () => {
    expect(() =>
      normalizeConfig({ ...minima, routes: [{ match: '*', destinations: ['fantasma'] }] }, {}),
    ).toThrow(/destino desconhecido/);
  });

  it('recusa valores fora de faixa em retry e porta', () => {
    expect(() => normalizeConfig({ ...minima, retry: { jitter: 2 } }, {})).toThrow(/jitter/);
    expect(() => normalizeConfig({ ...minima, retry: { maxAttempts: 0 } }, {})).toThrow(/maxAttempts/);
    expect(() => normalizeConfig({ ...minima, server: { port: 70000 } }, {})).toThrow(/port/);
  });

  it('recusa estruturas malformadas com mensagem útil', () => {
    expect(() => normalizeConfig('não é objeto', {})).toThrow(ConfigError);
    expect(() => normalizeConfig({ ...minima, routes: 'x' }, {})).toThrow(/routes/);
    expect(() => normalizeConfig({ ...minima, destinations: { x: {} } }, {})).toThrow(/url/);
  });

  it('lê e valida o exemplo versionado do repositório', () => {
    const config = loadConfig('config/relay.example.json', { RELAY_SECRET: 'segredo' });
    expect(Object.keys(config.destinations)).toContain('crm');
    expect(config.routes.length).toBeGreaterThan(0);
    expect(config.signature.secret).toBe('segredo');
  });

  it('erra com mensagem clara em JSON inválido ou arquivo ausente', () => {
    const { dir, cleanup } = makeTempDir('relay-config-');
    try {
      const ruim = join(dir, 'ruim.json');
      writeFileSync(ruim, '{ isso não é json', 'utf8');
      expect(() => loadConfig(ruim, {})).toThrow(/JSON inválido/);
      expect(() => loadConfig(join(dir, 'sumiu.json'), {})).toThrow(/Não consegui ler/);
    } finally {
      cleanup();
    }
  });
});

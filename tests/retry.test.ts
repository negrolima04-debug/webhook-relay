import { describe, expect, it } from 'vitest';
import { baseDelay, computeBackoff, nextAttempt, shouldRetry, DEFAULT_RETRY } from '../src/retry.js';
import type { RetryPolicy } from '../src/types.js';

const policy: RetryPolicy = { maxAttempts: 5, baseMs: 100, factor: 2, maxMs: 5000, jitter: 0 };

describe('retry com backoff exponencial', () => {
  it('o atraso cresce exponencialmente a cada tentativa', () => {
    const atrasos = [1, 2, 3, 4].map((n) => baseDelay(n, policy));
    expect(atrasos).toEqual([100, 200, 400, 800]);
    for (let i = 1; i < atrasos.length; i++) {
      expect(atrasos[i]!).toBeGreaterThan(atrasos[i - 1]!);
    }
  });

  it('respeita o teto maxMs', () => {
    expect(baseDelay(10, policy)).toBe(5000);
    expect(baseDelay(50, policy)).toBe(5000);
  });

  it('com jitter zero o backoff é determinístico e igual ao atraso base', () => {
    expect(computeBackoff(3, policy, () => 0.9)).toBe(400);
  });

  it('o jitter subtrai no máximo a fração configurada', () => {
    const comJitter: RetryPolicy = { ...policy, jitter: 0.2 };
    const pior = computeBackoff(3, comJitter, () => 1);
    const melhor = computeBackoff(3, comJitter, () => 0);
    expect(melhor).toBe(400);
    expect(pior).toBe(320);
    for (const r of [0.1, 0.35, 0.5, 0.77, 0.99]) {
      const valor = computeBackoff(3, comJitter, () => r);
      expect(valor).toBeGreaterThanOrEqual(320);
      expect(valor).toBeLessThanOrEqual(400);
    }
  });

  it('o jitter real fica sempre dentro da faixa esperada', () => {
    const comJitter: RetryPolicy = { ...policy, jitter: 0.5 };
    for (let i = 0; i < 200; i++) {
      const valor = computeBackoff(2, comJitter);
      expect(valor).toBeGreaterThanOrEqual(100);
      expect(valor).toBeLessThanOrEqual(200);
    }
  });

  it('shouldRetry corta no teto de tentativas', () => {
    expect(shouldRetry(0, policy)).toBe(true);
    expect(shouldRetry(4, policy)).toBe(true);
    expect(shouldRetry(5, policy)).toBe(false);
    expect(shouldRetry(6, policy)).toBe(false);
  });

  it('nextAttempt agenda enquanto há tentativas e depois manda para a fila morta', () => {
    const agora = 1_000_000;
    const primeira = nextAttempt(1, policy, agora, () => 0);
    expect(primeira).toEqual({ action: 'retry', delayMs: 100, nextAttemptAt: agora + 100 });

    const ultima = nextAttempt(4, policy, agora, () => 0);
    expect(ultima).toEqual({ action: 'retry', delayMs: 800, nextAttemptAt: agora + 800 });

    expect(nextAttempt(5, policy, agora, () => 0)).toEqual({ action: 'dead' });
  });

  it('a política padrão é conservadora e coerente', () => {
    expect(DEFAULT_RETRY.maxAttempts).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_RETRY.factor).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_RETRY.jitter).toBeGreaterThan(0);
    expect(DEFAULT_RETRY.jitter).toBeLessThanOrEqual(1);
    expect(baseDelay(1, DEFAULT_RETRY)).toBeLessThanOrEqual(DEFAULT_RETRY.maxMs);
  });
});

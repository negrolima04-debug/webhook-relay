import type { RetryPolicy } from './types.js';

/** Política padrão, usada quando a configuração omite campos. */
export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 5,
  baseMs: 1000,
  factor: 2,
  maxMs: 60_000,
  jitter: 0.2,
};

/**
 * Atraso determinístico, antes do jitter, para a tentativa `attempt`
 * (1 = primeira retentativa). Cresce exponencialmente até o teto `maxMs`.
 */
export function baseDelay(attempt: number, policy: RetryPolicy): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = policy.baseMs * Math.pow(policy.factor, safeAttempt - 1);
  return Math.min(raw, policy.maxMs);
}

/**
 * Atraso final aplicado a uma retentativa.
 *
 * O jitter subtrai uma fração aleatória do atraso base. Sem ele, mil eventos
 * que falharam juntos retornam juntos e derrubam o destino de novo — o
 * chamado "thundering herd". `rand` é injetável para tornar o teste
 * determinístico.
 */
export function computeBackoff(
  attempt: number,
  policy: RetryPolicy,
  rand: () => number = Math.random,
): number {
  const base = baseDelay(attempt, policy);
  const jitter = Math.min(Math.max(policy.jitter, 0), 1);
  const factor = 1 - jitter * rand();
  return Math.round(base * factor);
}

/** Indica se ainda há tentativas disponíveis depois de `attempts` falhas. */
export function shouldRetry(attempts: number, policy: RetryPolicy): boolean {
  return attempts < policy.maxAttempts;
}

/**
 * Decide o próximo passo de um item que acabou de falhar.
 *
 * Devolve `retry` com o instante da próxima tentativa, ou `dead` quando o teto
 * de tentativas foi atingido e o item deve ir para a fila morta.
 */
export function nextAttempt(
  attempts: number,
  policy: RetryPolicy,
  nowMs: number = Date.now(),
  rand: () => number = Math.random,
): { action: 'retry'; delayMs: number; nextAttemptAt: number } | { action: 'dead' } {
  if (!shouldRetry(attempts, policy)) return { action: 'dead' };
  const delayMs = computeBackoff(attempts, policy, rand);
  return { action: 'retry', delayMs, nextAttemptAt: nowMs + delayMs };
}

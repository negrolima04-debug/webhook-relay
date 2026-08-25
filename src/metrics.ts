import type { MetricsSnapshot } from './types.js';

/** Nomes dos contadores acumulados desde o início do processo. */
export type CounterName = 'received' | 'accepted' | 'duplicates' | 'rejected' | 'delivered' | 'failed';

/**
 * Contadores em memória.
 *
 * São contadores de processo, não de banco: reiniciar zera. As grandezas que
 * precisam sobreviver a um reinício (fila, entregues, mortos) vêm da própria
 * fila persistida, não daqui.
 */
export class Metrics {
  private readonly counters: Record<CounterName, number> = {
    received: 0,
    accepted: 0,
    duplicates: 0,
    rejected: 0,
    delivered: 0,
    failed: 0,
  };

  constructor(private readonly startedAtMs: number = Date.now()) {}

  /** Incrementa um contador. */
  increment(name: CounterName, by = 1): void {
    this.counters[name] += by;
  }

  /** Lê um contador. */
  get(name: CounterName): number {
    return this.counters[name];
  }

  /**
   * Monta o retrato exposto em `/metrics`, combinando os contadores do
   * processo com o estado atual da fila.
   */
  snapshot(
    queueStats: { queued: number; delivered: number; dead: number },
    nowMs: number = Date.now(),
  ): MetricsSnapshot {
    return {
      received: this.counters.received,
      accepted: this.counters.accepted,
      duplicates: this.counters.duplicates,
      rejected: this.counters.rejected,
      delivered: queueStats.delivered,
      failed: this.counters.failed,
      queued: queueStats.queued,
      dead: queueStats.dead,
      uptimeSeconds: Math.round((nowMs - this.startedAtMs) / 1000),
    };
  }

  /** Formato de texto no estilo Prometheus, para raspagem simples. */
  toPrometheus(queueStats: { queued: number; delivered: number; dead: number }): string {
    const snap = this.snapshot(queueStats);
    return (
      Object.entries(snap)
        .map(([key, value]) => `relay_${key} ${value}`)
        .join('\n') + '\n'
    );
  }
}

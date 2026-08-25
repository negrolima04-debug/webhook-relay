import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ItemStatus, QueueItem } from './types.js';

/** Uma linha do log de eventos aceitos, usada para idempotência. */
interface EventRecord {
  type: 'event';
  eventId: string;
  at: number;
}

/** Uma linha com o estado completo de um item após uma transição. */
interface ItemRecord {
  type: 'item';
  item: QueueItem;
}

type LogRecord = EventRecord | ItemRecord;

/** Dados necessários para criar um item novo. */
export interface NewItem {
  eventId: string;
  eventType: string;
  destination: string;
  payload: unknown;
}

/** Contagens agregadas do estado atual da fila. */
export interface QueueStats {
  queued: number;
  delivered: number;
  dead: number;
  events: number;
}

/**
 * Fila persistente em arquivo, no formato JSONL log-estruturado.
 *
 * Cada transição de estado anexa uma linha com o item inteiro; o último
 * registro de um `id` vence na releitura. Anexar é atômico o bastante para o
 * caso de uso (uma linha por `appendFileSync`) e sobrevive a um reinício sem
 * precisar de banco. A compactação reescreve o arquivo só com o estado final.
 */
export class FileQueue {
  private readonly logPath: string;
  private readonly deadPath: string;
  private readonly items = new Map<string, QueueItem>();
  private readonly seenEvents = new Set<string>();

  constructor(private readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.logPath = join(dataDir, 'queue.jsonl');
    this.deadPath = join(dataDir, 'dead.jsonl');
    this.replay();
  }

  /** Relê o log inteiro e reconstrói o estado em memória. */
  private replay(): void {
    if (!existsSync(this.logPath)) return;
    const content = readFileSync(this.logPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let record: LogRecord;
      try {
        record = JSON.parse(trimmed) as LogRecord;
      } catch {
        // Uma linha truncada por queda no meio da escrita é descartada:
        // o item correspondente reaparece na próxima entrega ou já foi
        // registrado por uma linha anterior íntegra.
        continue;
      }
      if (record.type === 'event') this.seenEvents.add(record.eventId);
      else if (record.type === 'item') {
        this.items.set(record.item.id, record.item);
        this.seenEvents.add(record.item.eventId);
      }
    }
  }

  private append(record: LogRecord): void {
    appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  /** Verdadeiro se este id de evento já foi aceito alguma vez. */
  hasEvent(eventId: string): boolean {
    return this.seenEvents.has(eventId);
  }

  /** Registra um evento aceito sem criar itens (ex.: nenhuma rota casou). */
  recordEvent(eventId: string, nowMs: number = Date.now()): void {
    if (this.seenEvents.has(eventId)) return;
    this.seenEvents.add(eventId);
    this.append({ type: 'event', eventId, at: nowMs });
  }

  /**
   * Cria um item por destino para um evento ainda não visto.
   *
   * Devolve lista vazia se o evento já era conhecido — é aqui que a
   * idempotência acontece, antes de qualquer entrega.
   */
  enqueue(news: NewItem[], nowMs: number = Date.now()): QueueItem[] {
    if (news.length === 0) return [];
    const eventId = news[0]!.eventId;
    if (this.seenEvents.has(eventId)) return [];

    const created: QueueItem[] = [];
    for (const nova of news) {
      const item: QueueItem = {
        id: randomUUID(),
        eventId: nova.eventId,
        eventType: nova.eventType,
        destination: nova.destination,
        payload: nova.payload,
        attempts: 0,
        nextAttemptAt: nowMs,
        status: 'pending',
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.items.set(item.id, item);
      this.append({ type: 'item', item });
      created.push(item);
    }
    this.seenEvents.add(eventId);
    return created;
  }

  /** Itens pendentes cujo instante de próxima tentativa já passou. */
  due(nowMs: number = Date.now()): QueueItem[] {
    return [...this.items.values()]
      .filter((item) => item.status === 'pending' && item.nextAttemptAt <= nowMs)
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.createdAt - b.createdAt);
  }

  /** Todos os itens pendentes, vencidos ou não. */
  pending(): QueueItem[] {
    return [...this.items.values()].filter((item) => item.status === 'pending');
  }

  /** Busca um item pelo identificador interno. */
  get(id: string): QueueItem | undefined {
    return this.items.get(id);
  }

  private update(id: string, patch: Partial<QueueItem>, nowMs: number): QueueItem | undefined {
    const current = this.items.get(id);
    if (!current) return undefined;
    const next: QueueItem = { ...current, ...patch, updatedAt: nowMs };
    this.items.set(id, next);
    this.append({ type: 'item', item: next });
    return next;
  }

  /** Marca a entrega como bem-sucedida. */
  markDelivered(id: string, attempts: number, nowMs: number = Date.now()): QueueItem | undefined {
    return this.update(id, { status: 'delivered' as ItemStatus, attempts, lastError: undefined }, nowMs);
  }

  /** Reagenda um item que falhou, com o instante calculado pelo backoff. */
  markRetry(
    id: string,
    attempts: number,
    nextAttemptAt: number,
    error: string,
    nowMs: number = Date.now(),
  ): QueueItem | undefined {
    return this.update(id, { status: 'pending' as ItemStatus, attempts, nextAttemptAt, lastError: error }, nowMs);
  }

  /**
   * Move um item para a fila morta.
   *
   * O item continua no log principal marcado como `dead`, e uma cópia vai para
   * `dead.jsonl` — esse arquivo é o que uma pessoa lê para reprocessar à mão.
   */
  markDead(id: string, attempts: number, error: string, nowMs: number = Date.now()): QueueItem | undefined {
    const updated = this.update(id, { status: 'dead' as ItemStatus, attempts, lastError: error }, nowMs);
    if (updated) appendFileSync(this.deadPath, `${JSON.stringify(updated)}\n`, 'utf8');
    return updated;
  }

  /** Lê a fila morta a partir do arquivo dedicado. */
  listDead(): QueueItem[] {
    if (!existsSync(this.deadPath)) return [];
    return readFileSync(this.deadPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as QueueItem);
  }

  /** Contagens do estado atual. */
  stats(): QueueStats {
    let queued = 0;
    let delivered = 0;
    let dead = 0;
    for (const item of this.items.values()) {
      if (item.status === 'pending') queued++;
      else if (item.status === 'delivered') delivered++;
      else dead++;
    }
    return { queued, delivered, dead, events: this.seenEvents.size };
  }

  /**
   * Reescreve o log só com o estado final de cada item mais os eventos
   * conhecidos, via arquivo temporário e `rename` para não perder o log se o
   * processo cair no meio.
   */
  compact(): void {
    const tmpPath = `${this.logPath}.tmp`;
    const lines: string[] = [];
    const withItems = new Set<string>();
    for (const item of this.items.values()) {
      withItems.add(item.eventId);
      lines.push(JSON.stringify({ type: 'item', item } satisfies ItemRecord));
    }
    for (const eventId of this.seenEvents) {
      if (withItems.has(eventId)) continue;
      lines.push(JSON.stringify({ type: 'event', eventId, at: Date.now() } satisfies EventRecord));
    }
    writeFileSync(tmpPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
    renameSync(tmpPath, this.logPath);
  }

  /** Caminho do arquivo de log, útil para inspeção e testes. */
  get path(): string {
    return this.logPath;
  }

  /** Caminho do arquivo da fila morta. */
  get deadLetterPath(): string {
    return this.deadPath;
  }

  /** Diretório de dados desta fila. */
  get directory(): string {
    return this.dataDir;
  }
}

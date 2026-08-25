import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, readFileSync } from 'node:fs';
import { FileQueue } from '../src/queue.js';
import { makeTempDir } from './helpers.js';

const limpezas: Array<() => void> = [];
afterEach(() => {
  while (limpezas.length > 0) limpezas.pop()?.();
});

function novaFila(): FileQueue {
  const { dir, cleanup } = makeTempDir('relay-queue-');
  limpezas.push(cleanup);
  return new FileQueue(dir);
}

describe('fila persistente em arquivo', () => {
  it('enfileira um item por destino', () => {
    const fila = novaFila();
    const itens = fila.enqueue([
      { eventId: 'evt_1', eventType: 'user.created', destination: 'crm', payload: { a: 1 } },
      { eventId: 'evt_1', eventType: 'user.created', destination: 'auditoria', payload: { a: 1 } },
    ]);
    expect(itens).toHaveLength(2);
    expect(fila.stats()).toMatchObject({ queued: 2, delivered: 0, dead: 0 });
  });

  it('ignora um evento repetido: idempotência por id', () => {
    const fila = novaFila();
    fila.enqueue([{ eventId: 'evt_1', eventType: 't', destination: 'crm', payload: {} }]);
    const segunda = fila.enqueue([{ eventId: 'evt_1', eventType: 't', destination: 'crm', payload: {} }]);
    expect(segunda).toEqual([]);
    expect(fila.hasEvent('evt_1')).toBe(true);
    expect(fila.stats().queued).toBe(1);
  });

  it('sobrevive a um reinício relendo o log JSONL', () => {
    const { dir, cleanup } = makeTempDir('relay-restart-');
    limpezas.push(cleanup);

    const primeira = new FileQueue(dir);
    primeira.enqueue([{ eventId: 'evt_1', eventType: 't', destination: 'crm', payload: { x: 9 } }]);

    const segunda = new FileQueue(dir);
    expect(segunda.stats().queued).toBe(1);
    expect(segunda.hasEvent('evt_1')).toBe(true);
    expect(segunda.pending()[0]?.payload).toEqual({ x: 9 });

    // E continua idempotente depois do reinício.
    expect(segunda.enqueue([{ eventId: 'evt_1', eventType: 't', destination: 'crm', payload: {} }])).toEqual([]);
  });

  it('preserva o último estado de cada item após o reinício', () => {
    const { dir, cleanup } = makeTempDir('relay-estado-');
    limpezas.push(cleanup);

    const primeira = new FileQueue(dir);
    const [item] = primeira.enqueue([{ eventId: 'e', eventType: 't', destination: 'd', payload: {} }]);
    primeira.markRetry(item!.id, 1, 5_000, 'HTTP 500');
    primeira.markDelivered(item!.id, 2);

    const segunda = new FileQueue(dir);
    expect(segunda.stats()).toMatchObject({ queued: 0, delivered: 1, dead: 0 });
    expect(segunda.get(item!.id)?.attempts).toBe(2);
  });

  it('due só devolve itens pendentes já vencidos', () => {
    const fila = novaFila();
    const [item] = fila.enqueue(
      [{ eventId: 'e', eventType: 't', destination: 'd', payload: {} }],
      1_000,
    );
    expect(fila.due(1_000)).toHaveLength(1);
    fila.markRetry(item!.id, 1, 2_000, 'erro', 1_000);
    expect(fila.due(1_500)).toHaveLength(0);
    expect(fila.due(2_000)).toHaveLength(1);
  });

  it('markDead move o item para a fila morta e para o arquivo dedicado', () => {
    const fila = novaFila();
    const [item] = fila.enqueue([{ eventId: 'e', eventType: 't', destination: 'd', payload: { v: 1 } }]);
    fila.markDead(item!.id, 3, 'HTTP 500');

    expect(fila.stats()).toMatchObject({ queued: 0, dead: 1 });
    const mortos = fila.listDead();
    expect(mortos).toHaveLength(1);
    expect(mortos[0]).toMatchObject({ eventId: 'e', attempts: 3, status: 'dead', lastError: 'HTTP 500' });
    expect(fila.due(Date.now())).toHaveLength(0);
  });

  it('recordEvent registra idempotência sem criar item', () => {
    const fila = novaFila();
    fila.recordEvent('evt_sem_rota');
    expect(fila.hasEvent('evt_sem_rota')).toBe(true);
    expect(fila.stats().queued).toBe(0);

    const outra = new FileQueue(fila.directory);
    expect(outra.hasEvent('evt_sem_rota')).toBe(true);
  });

  it('descarta linha corrompida no log sem derrubar a releitura', () => {
    const { dir, cleanup } = makeTempDir('relay-corrompido-');
    limpezas.push(cleanup);

    const primeira = new FileQueue(dir);
    primeira.enqueue([{ eventId: 'bom', eventType: 't', destination: 'd', payload: {} }]);
    // Simula uma queda no meio de uma escrita: linha truncada no fim do arquivo.
    appendFileSync(primeira.path, '{"type":"item","item":{"id":"trun', 'utf8');

    const segunda = new FileQueue(dir);
    expect(segunda.stats().queued).toBe(1);
    expect(segunda.hasEvent('bom')).toBe(true);
  });

  it('compact reescreve o log só com o estado final', () => {
    const fila = novaFila();
    const [item] = fila.enqueue([{ eventId: 'e', eventType: 't', destination: 'd', payload: {} }]);
    fila.markRetry(item!.id, 1, 10, 'x');
    fila.markRetry(item!.id, 2, 20, 'y');
    fila.markDelivered(item!.id, 3);

    const antes = readFileSync(fila.path, 'utf8').trim().split('\n').length;
    fila.compact();
    const depois = readFileSync(fila.path, 'utf8').trim().split('\n').length;

    expect(antes).toBe(4);
    expect(depois).toBe(1);
    expect(new FileQueue(fila.directory).stats()).toMatchObject({ delivered: 1, queued: 0 });
  });

  it('cria o diretório de dados se ele não existir', () => {
    const { dir, cleanup } = makeTempDir('relay-mkdir-');
    limpezas.push(cleanup);
    const fila = new FileQueue(`${dir}/a/b/c`);
    expect(fila.enqueue([{ eventId: 'e', eventType: 't', destination: 'd', payload: {} }])).toHaveLength(1);
  });
});

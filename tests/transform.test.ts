import { describe, expect, it } from 'vitest';
import { applyTransform, deletePath, getPath, setPath } from '../src/transform.js';

describe('transformação declarativa', () => {
  const evento = {
    id: 'evt_1',
    type: 'user.created',
    data: {
      user: { email: 'ana@exemplo.com', name: 'Ana Lima' },
      plan: 'pro',
      tags: ['beta', 'br'],
    },
  };

  it('mapeia campos de origem para caminhos aninhados no destino', () => {
    const saida = applyTransform(evento, {
      fields: {
        id: 'external_id',
        'data.user.email': 'contact.email',
        'data.user.name': 'contact.full_name',
        'data.plan': 'contact.attributes.plan',
      },
    });
    expect(saida).toEqual({
      external_id: 'evt_1',
      contact: { email: 'ana@exemplo.com', full_name: 'Ana Lima', attributes: { plan: 'pro' } },
    });
  });

  it('ignora campos de origem ausentes em vez de escrever null', () => {
    const saida = applyTransform(evento, {
      fields: { id: 'external_id', 'data.user.telefone': 'contact.phone' },
    }) as Record<string, unknown>;
    expect(saida).toEqual({ external_id: 'evt_1' });
    expect('contact' in saida).toBe(false);
  });

  it('escreve constantes por cima do mapeamento', () => {
    const saida = applyTransform(evento, {
      fields: { 'data.plan': 'plano' },
      constants: { source: 'webhook-relay', versao: 2 },
    });
    expect(saida).toEqual({ plano: 'pro', source: 'webhook-relay', versao: 2 });
  });

  it('passthrough copia o payload e drop remove campos sensíveis', () => {
    const saida = applyTransform(evento, {
      passthrough: true,
      drop: ['data.user.email'],
      constants: { redacted: true },
    }) as Record<string, unknown>;
    expect(getPath(saida, 'data.user.name')).toBe('Ana Lima');
    expect(getPath(saida, 'data.user.email')).toBeUndefined();
    expect(saida.redacted).toBe(true);
  });

  it('não muta o payload original', () => {
    const copia = structuredClone(evento);
    applyTransform(evento, { passthrough: true, drop: ['data.user.email'] });
    expect(evento).toEqual(copia);
  });

  it('sem configuração o payload passa intacto', () => {
    expect(applyTransform(evento)).toBe(evento);
  });

  it('acessa e escreve índices de array', () => {
    expect(getPath(evento, 'data.tags.1')).toBe('br');
    const saida = applyTransform(evento, { fields: { 'data.tags.0': 'labels.0' } });
    expect(saida).toEqual({ labels: ['beta'] });
  });

  it('getPath devolve undefined para caminhos quebrados sem lançar', () => {
    expect(getPath(evento, 'data.user.email.dominio')).toBeUndefined();
    expect(getPath(evento, 'nao.existe.mesmo')).toBeUndefined();
    expect(getPath(null, 'a.b')).toBeUndefined();
    expect(getPath(evento, 'data.tags.abc')).toBeUndefined();
  });

  it('setPath cria os níveis intermediários que faltam', () => {
    const alvo: Record<string, unknown> = {};
    setPath(alvo, 'a.b.c', 42);
    expect(alvo).toEqual({ a: { b: { c: 42 } } });
  });

  it('deletePath remove chave de objeto e posição de array', () => {
    const alvo: Record<string, unknown> = { a: { b: 1, c: 2 }, lista: [1, 2, 3] };
    deletePath(alvo, 'a.b');
    deletePath(alvo, 'lista.1');
    expect(alvo).toEqual({ a: { c: 2 }, lista: [1, 3] });
  });
});

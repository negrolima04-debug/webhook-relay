import { describe, expect, it } from 'vitest';
import { findRoute, matchesPattern, resolveDestinations } from '../src/router.js';
import type { RouteConfig } from '../src/types.js';

const rotas: RouteConfig[] = [
  { match: 'user.created', destinations: ['crm', 'auditoria'] },
  { match: 'invoice.*', destinations: ['faturamento'] },
  { match: '*', destinations: ['auditoria'] },
];

describe('roteamento por tipo de evento', () => {
  it('casa um tipo exato antes do curinga', () => {
    expect(resolveDestinations('user.created', rotas)).toEqual(['crm', 'auditoria']);
  });

  it('casa um prefixo com curinga', () => {
    expect(resolveDestinations('invoice.paid', rotas)).toEqual(['faturamento']);
    expect(resolveDestinations('invoice.failed', rotas)).toEqual(['faturamento']);
  });

  it('cai no curinga total quando nada mais casa', () => {
    expect(resolveDestinations('qualquer.coisa', rotas)).toEqual(['auditoria']);
  });

  it('a primeira rota que casa vence, na ordem do arquivo', () => {
    const invertidas: RouteConfig[] = [{ match: '*', destinations: ['auditoria'] }, ...rotas.slice(0, 2)];
    expect(resolveDestinations('user.created', invertidas)).toEqual(['auditoria']);
  });

  it('devolve lista vazia quando nenhuma rota casa', () => {
    expect(resolveDestinations('user.created', [{ match: 'invoice.*', destinations: ['x'] }])).toEqual([]);
  });

  it('remove destinos repetidos dentro de uma rota', () => {
    expect(resolveDestinations('a', [{ match: '*', destinations: ['x', 'x', 'y'] }])).toEqual(['x', 'y']);
  });

  it('o curinga de prefixo exige algo depois do ponto', () => {
    expect(matchesPattern('invoice', 'invoice.*')).toBe(false);
    expect(matchesPattern('invoice.', 'invoice.*')).toBe(false);
    expect(matchesPattern('invoice.paid', 'invoice.*')).toBe(true);
    expect(matchesPattern('invoiceX.paid', 'invoice.*')).toBe(false);
  });

  it('padrões literais não casam por prefixo acidental', () => {
    expect(matchesPattern('user.created.v2', 'user.created')).toBe(false);
    expect(matchesPattern('user.created', 'user.created')).toBe(true);
  });

  it('findRoute devolve a regra usada, útil para diagnóstico', () => {
    expect(findRoute('invoice.paid', rotas)?.match).toBe('invoice.*');
    expect(findRoute('nada', [])).toBeUndefined();
  });
});

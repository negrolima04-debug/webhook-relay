import type { RouteConfig } from './types.js';

/**
 * Testa um tipo de evento contra um padrão de rota.
 *
 * Regras aceitas, propositalmente restritas para não virar uma linguagem:
 *  - `*` casa com qualquer tipo;
 *  - `user.*` casa com qualquer tipo que comece por `user.`;
 *  - qualquer outro padrão é comparação literal exata.
 */
export function matchesPattern(eventType: string, pattern: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1);
    return eventType.startsWith(prefix) && eventType.length > prefix.length;
  }
  return eventType === pattern;
}

/**
 * Resolve os destinos de um evento.
 *
 * As rotas são avaliadas na ordem da configuração e a primeira que casa vence.
 * Isso deixa o arquivo legível de cima para baixo: regras específicas primeiro,
 * curinga por último. Uma rota pode citar vários destinos, e aí o evento vira
 * um item de fila por destino.
 */
export function resolveDestinations(eventType: string, routes: RouteConfig[]): string[] {
  for (const route of routes) {
    if (matchesPattern(eventType, route.match)) {
      return [...new Set(route.destinations)];
    }
  }
  return [];
}

/** Encontra a rota que responde por um tipo de evento, se houver. */
export function findRoute(eventType: string, routes: RouteConfig[]): RouteConfig | undefined {
  return routes.find((route) => matchesPattern(eventType, route.match));
}

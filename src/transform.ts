import type { TransformConfig } from './types.js';

/** Divide um caminho em notação de ponto nos seus segmentos. */
export function splitPath(path: string): string[] {
  return path.split('.').filter((segment) => segment.length > 0);
}

function isIndex(segment: string): boolean {
  return /^\d+$/.test(segment);
}

/**
 * Lê um valor por caminho de ponto. Segmentos numéricos indexam arrays.
 * Devolve `undefined` quando qualquer nível do caminho não existe.
 */
export function getPath(source: unknown, path: string): unknown {
  const segments = splitPath(path);
  let current: unknown = source;
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      if (!isIndex(segment)) return undefined;
      current = current[Number(segment)];
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Escreve um valor por caminho de ponto, criando os níveis intermediários.
 * Um segmento numérico cria um array; qualquer outro cria um objeto.
 */
export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = splitPath(path);
  if (segments.length === 0) return;

  let current: Record<string, unknown> | unknown[] = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    const nextSegment = segments[i + 1]!;
    const container = Array.isArray(current)
      ? (current as unknown[])[Number(segment)]
      : (current as Record<string, unknown>)[segment];

    if (container === null || typeof container !== 'object') {
      const created: Record<string, unknown> | unknown[] = isIndex(nextSegment) ? [] : {};
      if (Array.isArray(current)) (current as unknown[])[Number(segment)] = created;
      else (current as Record<string, unknown>)[segment] = created;
      current = created;
    } else {
      current = container as Record<string, unknown> | unknown[];
    }
  }

  const last = segments[segments.length - 1]!;
  if (Array.isArray(current)) (current as unknown[])[Number(last)] = value;
  else (current as Record<string, unknown>)[last] = value;
}

/** Remove um caminho do objeto, se ele existir. */
export function deletePath(target: Record<string, unknown>, path: string): void {
  const segments = splitPath(path);
  if (segments.length === 0) return;
  const parentPath = segments.slice(0, -1).join('.');
  const parent = parentPath.length === 0 ? target : getPath(target, parentPath);
  if (parent === null || typeof parent !== 'object') return;
  const last = segments[segments.length - 1]!;
  if (Array.isArray(parent)) {
    if (isIndex(last)) (parent as unknown[]).splice(Number(last), 1);
    return;
  }
  delete (parent as Record<string, unknown>)[last];
}

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Aplica a transformação declarativa a um payload.
 *
 * A ordem é fixa e importa: `passthrough` copia a base, `fields` mapeia da
 * origem para o destino, `constants` sobrescreve com valores fixos e `drop`
 * remove por último — assim dá para copiar tudo e apagar só o que sobra.
 * Um campo de origem ausente é simplesmente ignorado, em vez de virar `null`.
 */
export function applyTransform(payload: unknown, config?: TransformConfig): unknown {
  if (!config) return payload;

  const base: Record<string, unknown> =
    config.passthrough === true && payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (deepClone(payload) as Record<string, unknown>)
      : {};

  if (config.fields) {
    for (const [from, to] of Object.entries(config.fields)) {
      const value = getPath(payload, from);
      if (value === undefined) continue;
      setPath(base, to, deepClone(value));
    }
  }

  if (config.constants) {
    for (const [to, value] of Object.entries(config.constants)) {
      setPath(base, to, deepClone(value));
    }
  }

  if (config.drop) {
    for (const path of config.drop) deletePath(base, path);
  }

  return base;
}

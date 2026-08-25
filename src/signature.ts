import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SignatureConfig, SignatureResult } from './types.js';

/**
 * Monta a string canônica assinada: `<timestamp>.<corpo cru>`.
 *
 * O corpo entra como `Buffer`, nunca como objeto reparseado: qualquer
 * round-trip por `JSON.parse`/`JSON.stringify` pode reordenar chaves, mudar
 * espaçamento ou reescrever escapes, e aí os bytes assinados pelo emissor
 * deixam de ser os bytes que verificamos.
 */
export function signingPayload(timestamp: string, rawBody: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]);
}

/** Calcula a assinatura hexadecimal esperada para um corpo cru. */
export function computeSignature(
  secret: string,
  timestamp: string,
  rawBody: Buffer,
): string {
  return createHmac('sha256', secret).update(signingPayload(timestamp, rawBody)).digest('hex');
}

/** Formata o header de assinatura no formato transmitido (`sha256=<hex>`). */
export function formatSignatureHeader(
  secret: string,
  timestamp: string,
  rawBody: Buffer,
): string {
  return `sha256=${computeSignature(secret, timestamp, rawBody)}`;
}

/**
 * Comparação de tempo constante entre duas strings hexadecimais.
 *
 * `timingSafeEqual` lança se os buffers têm tamanhos diferentes, então o
 * tamanho é checado antes — essa checagem não vaza nada além do comprimento,
 * que já é público no formato do header.
 */
export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Extrai o hexadecimal de um header `sha256=<hex>` (ou hex puro). */
export function parseSignatureHeader(header: string): string | null {
  const trimmed = header.trim();
  const value = trimmed.startsWith('sha256=') ? trimmed.slice('sha256='.length) : trimmed;
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  return value.toLowerCase();
}

/**
 * Verifica assinatura e frescor do timestamp.
 *
 * A ordem importa: o timestamp é validado antes do HMAC para que um replay de
 * uma requisição legitimamente assinada, porém antiga, seja recusado como
 * `expired` e não aceito como válido.
 */
export function verifySignature(
  rawBody: Buffer,
  headers: Record<string, string | undefined>,
  config: SignatureConfig,
  nowMs: number = Date.now(),
): SignatureResult {
  const rawSignature = headers[config.signatureHeader.toLowerCase()];
  const rawTimestamp = headers[config.timestampHeader.toLowerCase()];

  if (!rawSignature || !rawTimestamp) return { ok: false, reason: 'missing' };

  const signature = parseSignatureHeader(rawSignature);
  if (signature === null) return { ok: false, reason: 'malformed' };

  if (!/^\d+$/.test(rawTimestamp.trim())) return { ok: false, reason: 'malformed' };
  const timestampSeconds = Number(rawTimestamp.trim());

  const driftSeconds = Math.abs(nowMs / 1000 - timestampSeconds);
  if (driftSeconds > config.toleranceSeconds) return { ok: false, reason: 'expired' };

  const expected = computeSignature(config.secret, rawTimestamp.trim(), rawBody);
  if (!safeEqualHex(expected, signature)) return { ok: false, reason: 'invalid' };

  return { ok: true };
}

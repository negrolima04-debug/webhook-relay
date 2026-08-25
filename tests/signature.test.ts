import { describe, expect, it } from 'vitest';
import {
  computeSignature,
  formatSignatureHeader,
  parseSignatureHeader,
  safeEqualHex,
  verifySignature,
} from '../src/signature.js';
import type { SignatureConfig } from '../src/types.js';

const config: SignatureConfig = {
  enabled: true,
  secret: 'segredo',
  signatureHeader: 'x-relay-signature',
  timestampHeader: 'x-relay-timestamp',
  toleranceSeconds: 300,
};

const nowMs = 1_700_000_000_000;
const nowSeconds = Math.floor(nowMs / 1000);

function headersFor(body: string, timestamp = String(nowSeconds), secret = config.secret) {
  return {
    'x-relay-timestamp': timestamp,
    'x-relay-signature': formatSignatureHeader(secret, timestamp, Buffer.from(body, 'utf8')),
  };
}

describe('assinatura HMAC-SHA256', () => {
  it('aceita uma assinatura válida dentro da janela de tolerância', () => {
    const body = '{"id":"evt_1","type":"user.created"}';
    const result = verifySignature(Buffer.from(body), headersFor(body), config, nowMs);
    expect(result).toEqual({ ok: true });
  });

  it('recusa uma assinatura inválida (segredo errado)', () => {
    const body = '{"id":"evt_1"}';
    const headers = headersFor(body, String(nowSeconds), 'outro-segredo');
    const result = verifySignature(Buffer.from(body), headers, config, nowMs);
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('recusa quando os headers de assinatura estão ausentes', () => {
    const body = '{"id":"evt_1"}';
    expect(verifySignature(Buffer.from(body), {}, config, nowMs)).toEqual({ ok: false, reason: 'missing' });
    expect(
      verifySignature(Buffer.from(body), { 'x-relay-timestamp': String(nowSeconds) }, config, nowMs),
    ).toEqual({ ok: false, reason: 'missing' });
  });

  it('recusa um timestamp fora da tolerância, mesmo com assinatura correta (replay)', () => {
    const body = '{"id":"evt_1"}';
    const antigo = String(nowSeconds - 3600);
    const headers = headersFor(body, antigo);
    const result = verifySignature(Buffer.from(body), headers, config, nowMs);
    expect(result).toEqual({ ok: false, reason: 'expired' });
  });

  it('recusa também um timestamp muito no futuro', () => {
    const body = '{"id":"evt_1"}';
    const headers = headersFor(body, String(nowSeconds + 3600));
    expect(verifySignature(Buffer.from(body), headers, config, nowMs)).toEqual({ ok: false, reason: 'expired' });
  });

  it('recusa headers malformados sem lançar exceção', () => {
    const body = '{"id":"evt_1"}';
    const base = headersFor(body);
    expect(
      verifySignature(Buffer.from(body), { ...base, 'x-relay-signature': 'sha256=nao-e-hex' }, config, nowMs),
    ).toEqual({ ok: false, reason: 'malformed' });
    expect(verifySignature(Buffer.from(body), { ...base, 'x-relay-timestamp': 'ontem' }, config, nowMs)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('a assinatura muda quando o corpo cru muda, mesmo com JSON equivalente', () => {
    // Mesmos dados, bytes diferentes: é exatamente o que quebra quando alguém
    // assina o objeto reparseado em vez do corpo original.
    const original = '{"id":"evt_1","valor":10}';
    const reserializado = JSON.stringify(JSON.parse(original.replace('"valor":10', '"valor":10 ')));
    const espacado = '{ "id": "evt_1", "valor": 10 }';

    const assinaturaOriginal = computeSignature('segredo', String(nowSeconds), Buffer.from(original));
    const assinaturaEspacada = computeSignature('segredo', String(nowSeconds), Buffer.from(espacado));

    expect(JSON.parse(original)).toEqual(JSON.parse(espacado));
    expect(assinaturaOriginal).not.toBe(assinaturaEspacada);
    expect(reserializado).not.toBe(espacado);

    // Verificar o corpo espaçado com a assinatura do original falha.
    const result = verifySignature(
      Buffer.from(espacado),
      { 'x-relay-timestamp': String(nowSeconds), 'x-relay-signature': `sha256=${assinaturaOriginal}` },
      config,
      nowMs,
    );
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('a assinatura cobre bytes, então UTF-8 multibyte é preservado', () => {
    const body = '{"nome":"João","cidade":"Brasília"}';
    const buf = Buffer.from(body, 'utf8');
    expect(buf.length).toBeGreaterThan(body.length);
    const result = verifySignature(buf, headersFor(body), config, nowMs);
    expect(result).toEqual({ ok: true });
  });

  it('parseSignatureHeader aceita com e sem prefixo e rejeita lixo', () => {
    const hex = 'a'.repeat(64);
    expect(parseSignatureHeader(`sha256=${hex}`)).toBe(hex);
    expect(parseSignatureHeader(hex.toUpperCase())).toBe(hex);
    expect(parseSignatureHeader('sha256=curto')).toBeNull();
    expect(parseSignatureHeader('')).toBeNull();
  });

  it('safeEqualHex compara sem lançar em tamanhos diferentes', () => {
    expect(safeEqualHex('abcd', 'abcd')).toBe(true);
    expect(safeEqualHex('abcd', 'abce')).toBe(false);
    expect(safeEqualHex('abcd', 'ab')).toBe(false);
    expect(safeEqualHex('', '')).toBe(false);
  });

  it('o timestamp entra na string assinada, então mudar só o timestamp invalida', () => {
    const body = '{"id":"evt_1"}';
    const headers = headersFor(body);
    const adulterado = { ...headers, 'x-relay-timestamp': String(nowSeconds - 1) };
    expect(verifySignature(Buffer.from(body), adulterado, config, nowMs)).toEqual({ ok: false, reason: 'invalid' });
  });
});

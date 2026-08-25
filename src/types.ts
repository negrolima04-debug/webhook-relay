/**
 * Tipos centrais do relay. Tudo que atravessa a fronteira entre módulos
 * passa por aqui, para que o modo `strict` do TypeScript sirva de contrato.
 */

/** Status de um item no ciclo de vida da fila. */
export type ItemStatus = 'pending' | 'delivered' | 'dead';

/** Um evento como chegou pela rede, antes de ser roteado. */
export interface IncomingEvent {
  /** Chave de idempotência. Dois eventos com o mesmo id são entregues uma vez só. */
  eventId: string;
  /** Tipo do evento, usado pelo roteador (ex.: `user.created`). */
  eventType: string;
  /** Corpo já parseado. O corpo cru só é usado na verificação de assinatura. */
  payload: unknown;
  /** Momento de recepção (epoch ms). */
  receivedAt: number;
}

/** Uma unidade de trabalho da fila: um evento destinado a um destino. */
export interface QueueItem {
  /** Identificador interno, único por (evento, destino). */
  id: string;
  eventId: string;
  eventType: string;
  /** Nome do destino, conforme a chave em `destinations` na configuração. */
  destination: string;
  payload: unknown;
  /** Quantas entregas já foram tentadas. */
  attempts: number;
  /** Epoch ms a partir do qual o item pode ser tentado de novo. */
  nextAttemptAt: number;
  status: ItemStatus;
  createdAt: number;
  updatedAt: number;
  /** Mensagem do último erro de entrega, se houve. */
  lastError?: string;
}

/** Política de retry com backoff exponencial e jitter. */
export interface RetryPolicy {
  /** Número máximo de tentativas antes da fila morta. */
  maxAttempts: number;
  /** Atraso base, em ms, da primeira retentativa. */
  baseMs: number;
  /** Multiplicador exponencial aplicado a cada tentativa. */
  factor: number;
  /** Teto do atraso, em ms, antes do jitter. */
  maxMs: number;
  /**
   * Fração de jitter, entre 0 e 1. Com 0.2, o atraso final é sorteado
   * entre 80% e 100% do atraso calculado.
   */
  jitter: number;
}

/** Regras de verificação de assinatura HMAC. */
export interface SignatureConfig {
  /** Se falso, o endpoint aceita qualquer corpo (útil só em desenvolvimento). */
  enabled: boolean;
  /** Segredo compartilhado. `RELAY_SECRET` no ambiente tem precedência. */
  secret: string;
  /** Header que carrega a assinatura, no formato `sha256=<hex>`. */
  signatureHeader: string;
  /** Header que carrega o timestamp Unix em segundos. */
  timestampHeader: string;
  /** Janela de tolerância, em segundos, para barrar replay. */
  toleranceSeconds: number;
}

/** Mapa declarativo de transformação origem -> destino. */
export interface TransformConfig {
  /**
   * Mapa `caminho.na.origem` -> `caminho.no.destino`, ambos em notação de ponto.
   * Índices numéricos acessam posições de array (`items.0.sku`).
   */
  fields?: Record<string, string>;
  /** Campos fixos escritos no destino, independentes da origem. */
  constants?: Record<string, unknown>;
  /** Se verdadeiro, o payload original é copiado antes do mapeamento. */
  passthrough?: boolean;
  /** Caminhos removidos do resultado, aplicados por último. */
  drop?: string[];
}

/** Um destino de reencaminhamento. */
export interface DestinationConfig {
  url: string;
  method?: 'POST' | 'PUT' | 'PATCH';
  headers?: Record<string, string>;
  timeoutMs?: number;
  transform?: TransformConfig;
}

/** Uma regra de roteamento por tipo de evento. */
export interface RouteConfig {
  /** Padrão de tipo. Aceita `*` como curinga de sufixo (`user.*`) ou total (`*`). */
  match: string;
  /** Destinos que recebem o evento. Um evento pode abrir vários itens de fila. */
  destinations: string[];
}

/** Configuração completa do relay. */
export interface RelayConfig {
  server: {
    host: string;
    port: number;
    /** Caminho do endpoint de ingestão. */
    webhookPath: string;
    /** Tamanho máximo do corpo aceito, em bytes. */
    maxBodyBytes: number;
  };
  signature: SignatureConfig;
  /** Caminho, em notação de ponto, de onde extrair o id do evento no corpo. */
  eventIdPath: string;
  /** Caminho, em notação de ponto, de onde extrair o tipo do evento. */
  eventTypePath: string;
  /** Diretório onde a fila e a fila morta são persistidas. */
  dataDir: string;
  retry: RetryPolicy;
  /** Intervalo do laço do worker, em ms. */
  workerIntervalMs: number;
  destinations: Record<string, DestinationConfig>;
  routes: RouteConfig[];
}

/** Contadores expostos em `/metrics`. */
export interface MetricsSnapshot {
  received: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  delivered: number;
  failed: number;
  queued: number;
  dead: number;
  uptimeSeconds: number;
}

/** Resultado da verificação de assinatura. */
export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'malformed' | 'invalid' | 'expired' };

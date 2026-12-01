import { createHash } from 'node:crypto';
import { type Embedder, type EmbeddingPurpose } from '../../application/ports/ai.js';
import { type Logger } from '../../application/ports/system.js';
import { ProviderError } from '../../domain/shared/errors.js';
import { normalizeForMatch } from '../../domain/text/normalize.js';

/**
 * Embeddings locales con transformers.js (ONNX en CPU). Sin coste ni clave; el modelo se descarga
 * una vez a `cacheDir`. Por defecto multilingual-e5-small (384 dims, español e inglés), que
 * requiere los prefijos "query: " / "passage: ".
 */
export class LocalTransformersEmbedder implements Embedder {
  private extractor: Promise<(texts: string[], options: object) => Promise<{ tolist(): number[][] }>> | null =
    null;

  constructor(
    readonly modelId: string,
    readonly dimension: number,
    private readonly cacheDir: string,
    private readonly logger: Logger,
  ) {}

  async embed(texts: readonly string[], purpose: EmbeddingPurpose): Promise<number[][]> {
    if (!texts.length) return [];
    const extractor = await this.load();
    const prefix = this.modelId.includes('e5') ? (purpose === 'query' ? 'query: ' : 'passage: ') : '';
    const output = await extractor(
      texts.map((t) => prefix + t),
      { pooling: 'mean', normalize: true },
    );
    const vectors = output.tolist();
    const actual = vectors[0]?.length;
    if (actual !== this.dimension) {
      throw new ProviderError(
        `El modelo ${this.modelId} devuelve ${actual} dimensiones; se esperaban ${this.dimension}.`,
        { retryable: false },
      );
    }
    return vectors;
  }

  /** Carga perezosa y única (también en llamadas concurrentes). */
  private load(): NonNullable<typeof this.extractor> {
    this.extractor ??= (async () => {
      const started = Date.now();
      const { env, pipeline } = await import('@huggingface/transformers');
      env.cacheDir = this.cacheDir;
      const pipe = await pipeline('feature-extraction', this.modelId, { dtype: 'q8' });
      this.logger.info('Modelo de embeddings cargado', { model: this.modelId, ms: Date.now() - started });
      return pipe;
    })();
    return this.extractor;
  }
}

/** Voyage AI (proveedor de embeddings recomendado por Anthropic). Opcional. */
export class VoyageEmbedder implements Embedder {
  constructor(
    readonly modelId: string,
    readonly dimension: number,
    private readonly apiKey: string,
  ) {}

  async embed(texts: readonly string[], purpose: EmbeddingPurpose): Promise<number[][]> {
    if (!texts.length) return [];
    const response = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        input: texts,
        model: this.modelId,
        input_type: purpose,
        output_dimension: this.dimension,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      // 429 y 5xx son transitorios; el resto (clave, petición) fallará igual al repetirlo.
      const retryable = response.status === 429 || response.status >= 500;
      throw new ProviderError(`Voyage respondió ${response.status}.`, { retryable });
    }
    const body = (await response.json()) as { data: { embedding: number[]; index: number }[] };
    return body.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
}

/**
 * Feature hashing de palabras y trigramas de caracteres. Determinista, instantáneo y sin
 * dependencias: para tests y para probar sin descargar modelos. Calidad semántica limitada
 * (solo similitud léxica).
 */
export class HashingEmbedder implements Embedder {
  readonly modelId = 'hashing-v1';

  constructor(readonly dimension = 384) {}

  /** El propósito no cambia nada: el hashing es simétrico entre consulta y documento. */
  embed(texts: readonly string[], _purpose: EmbeddingPurpose): Promise<number[][]> {
    return Promise.resolve(texts.map((t) => this.vector(t)));
  }

  private vector(text: string): number[] {
    const v = new Array<number>(this.dimension).fill(0);
    const normalized = normalizeForMatch(text);
    const words = normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const features = [
      ...words,
      ...words.flatMap((w) => {
        const padded = `#${w}#`;
        return Array.from({ length: Math.max(padded.length - 2, 0) }, (_, i) => padded.slice(i, i + 3));
      }),
    ];
    for (const feature of features) {
      const digest = createHash('md5').update(feature).digest();
      const index = digest.readUInt32BE(0) % this.dimension;
      v[index] = (v[index] ?? 0) + ((digest[4] ?? 0) & 1 ? 1 : -1);
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  }
}

import { type FetchedResource, type UrlFetcher } from '../../src/application/ports/importing.js';
import { SourceUnavailableError } from '../../src/domain/shared/errors.js';
import {
  type AnswerGenerator,
  type AnswerOptions,
  type CommunitySummarizer,
  type ExtractionRequest,
  type GeneratedAnswer,
  type KnowledgeExtractor,
} from '../../src/application/ports/ai.js';
import { type Clock, type IdGenerator } from '../../src/application/ports/system.js';
import { type AnswerContext } from '../../src/domain/answering/context.js';
import { type RawExtraction } from '../../src/domain/graph/extraction.js';

/** Extractor determinista: para cada fragmento devuelve lo que diga la función dada. */
export class FakeExtractor implements KnowledgeExtractor {
  readonly requests: ExtractionRequest[] = [];

  constructor(
    private readonly respond: (request: ExtractionRequest) => RawExtraction,
    public version = 'fake-1',
  ) {}

  extract(request: ExtractionRequest): Promise<RawExtraction> {
    this.requests.push(request);
    return Promise.resolve(this.respond(request));
  }
}

/**
 * Extractor "por reglas" para el corpus de tests: busca tripletas declaradas que aparezcan en el
 * fragmento (la cita es la frase que contiene ambos nombres), imitando lo que haría el LLM.
 */
export function tripleExtractor(
  triples: readonly { source: [string, string]; type: string; target: [string, string]; quote: string }[],
): FakeExtractor {
  return new FakeExtractor(({ chunkText }) => {
    const present = triples.filter((t) => chunkText.includes(t.quote));
    const entities = new Map<string, { name: string; type: string; description: string }>();
    for (const t of present) {
      for (const [name, type] of [t.source, t.target]) {
        entities.set(name, { name, type, description: `${name} aparece en el texto.` });
      }
    }
    return {
      entities: [...entities.values()],
      relations: present.map((t) => ({
        source: t.source[0],
        target: t.target[0],
        type: t.type,
        description: `${t.source[0]} ${t.type} ${t.target[0]}`,
        quote: t.quote,
      })),
    };
  });
}

/** Generador que cita todo lo que recibe (y opcionalmente una etiqueta inventada). */
export class EchoAnswerGenerator implements AnswerGenerator {
  readonly contexts: AnswerContext[] = [];

  constructor(private readonly extraMarker?: string) {}

  answer(_question: string, context: AnswerContext, options: AnswerOptions = {}): Promise<GeneratedAnswer> {
    this.contexts.push(context);
    const labels = context.items.map((i) => i.label);
    const extra = this.extraMarker ? ` [${this.extraMarker}]` : '';
    const answer = `Respuesta basada en [${labels.join(', ')}]${extra}.`;
    // En streaming, emite la respuesta palabra a palabra como haría el modelo.
    if (options.onDelta) for (const piece of answer.split(/(?<= )/)) options.onDelta(piece);
    return Promise.resolve({ answer, insufficientContext: false });
  }
}

export const fakeSummarizer: CommunitySummarizer = {
  summarize: ({ entities }) =>
    Promise.resolve({
      title: `Comunidad de ${entities
        .map((e) => e.name)
        .sort()
        .join(', ')}`,
      summary: `Grupo de ${entities.length} entidades relacionadas.`,
    }),
};

export function sequentialIds(prefix = '00000000-0000-4000-8000-'): IdGenerator {
  let n = 0;
  return { next: () => `${prefix}${String(++n).padStart(12, '0')}` };
}

export function fixedClock(start = new Date('2026-01-01T00:00:00Z')): Clock & { advance(ms: number): void } {
  let t = start.getTime();
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
  };
}

/** Descargador en memoria: URL → recurso. Las URLs no registradas responden como un 404. */
export class FakeUrlFetcher implements UrlFetcher {
  readonly requested: string[] = [];
  constructor(readonly resources: Record<string, Omit<FetchedResource, 'url'>> = {}) {}

  fetch(url: URL): Promise<FetchedResource> {
    this.requested.push(url.href);
    const resource = this.resources[url.href];
    if (!resource) return Promise.reject(new SourceUnavailableError('La URL respondió 404.'));
    return Promise.resolve({ ...resource, url: url.href });
  }
}

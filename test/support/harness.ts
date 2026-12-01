import { BuildCommunities } from '../../src/application/communities/build-communities.js';
import { ManageDocuments } from '../../src/application/documents/manage-documents.js';
import { ExploreGraph } from '../../src/application/graph/explore-graph.js';
import { ProcessDocument } from '../../src/application/ingestion/process-document.js';
import { ImportDocument } from '../../src/application/ingestion/import-document.js';
import { IngestionWorker } from '../../src/application/ingestion/ingestion-worker.js';
import { SubmitDocument } from '../../src/application/ingestion/submit-document.js';
import { DefaultTextExtractor } from '../../src/infrastructure/importing/text-extractor.js';
import { type AnswerGenerator, type KnowledgeExtractor } from '../../src/application/ports/ai.js';
import { type IngestionQueue } from '../../src/application/ports/jobs.js';
import {
  type ChunkRepository,
  type CommunityRepository,
  type DocumentRepository,
  type GraphRepository,
} from '../../src/application/ports/repositories.js';
import { AnswerQuestion } from '../../src/application/query/answer-question.js';
import { HashingEmbedder } from '../../src/infrastructure/embeddings/embedders.js';
import { InProcessQueue } from '../../src/infrastructure/jobs/in-process-queue.js';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { MemoryStore } from '../../src/infrastructure/persistence/memory/memory-store.js';
import { sha256Hasher } from '../../src/infrastructure/system/system.js';
import { TRIPLES } from './corpus.js';
import {
  EchoAnswerGenerator,
  FakeUrlFetcher,
  fakeSummarizer,
  fixedClock,
  sequentialIds,
  tripleExtractor,
} from './fakes.js';

export interface Repositories {
  documents: DocumentRepository;
  chunks: ChunkRepository;
  graph: GraphRepository;
  communities: CommunityRepository;
}

export function memoryRepositories(): Repositories & { store: MemoryStore } {
  const store = new MemoryStore();
  return {
    store,
    documents: store.documents,
    chunks: store.chunks,
    graph: store.graph,
    communities: store.communityRepository,
  };
}

/** Ensambla todos los casos de uso sobre unos repositorios con dobles de IA deterministas. */
export function buildHarness(
  options: {
    repos?: Repositories;
    extractor?: KnowledgeExtractor;
    generator?: AnswerGenerator;
    mergeThreshold?: number;
    ids?: { next(): string };
    fetcher?: FakeUrlFetcher;
    maxAttempts?: number;
    maxClusterSize?: number;
  } = {},
) {
  const repos = options.repos ?? memoryRepositories();
  const embedder = new HashingEmbedder(384);
  const extractor = options.extractor ?? tripleExtractor(TRIPLES);
  const generator = options.generator ?? new EchoAnswerGenerator();
  const ids = options.ids ?? sequentialIds();
  const clock = fixedClock();
  const base = { ids, clock, logger: silentLogger };

  const processDocument = new ProcessDocument(
    { ...repos, embedder, extractor, hasher: sha256Hasher, ...base },
    {
      chunking: { size: 400, overlap: 40 },
      embeddingBatchSize: 8,
      entityMergeThreshold: options.mergeThreshold ?? 0.97,
      knownEntitiesHint: 20,
      groundingMinSimilarity: 0.85,
    },
  );
  const worker = new IngestionWorker({
    process: processDocument,
    documents: repos.documents,
    clock,
    logger: silentLogger,
  });
  // Esperas de reintento de milisegundos: los tests ejercitan el backoff sin esperar de verdad.
  const queue: IngestionQueue = new InProcessQueue(
    (job) => worker.handle(job),
    { concurrency: 1, maxAttempts: options.maxAttempts ?? 3, retryBaseMs: 1, retryMaxMs: 4 },
    silentLogger,
  );
  const submit = new SubmitDocument({ ...repos, queue, hasher: sha256Hasher, ...base });
  const fetcher = options.fetcher ?? new FakeUrlFetcher();

  return {
    repos,
    embedder,
    extractor,
    generator,
    queue,
    processDocument,
    submit,
    fetcher,
    importer: new ImportDocument({
      submit,
      extractor: new DefaultTextExtractor(),
      fetcher,
      logger: silentLogger,
    }),
    manage: new ManageDocuments({ documents: repos.documents, graph: repos.graph, queue, clock }),
    answer: new AnswerQuestion(
      { ...repos, embedder, generator, ...base },
      {
        chunkCandidates: 10,
        chunksInContext: 4,
        seedEntities: 3,
        defaultMaxHops: 2,
        relationCandidates: 100,
        relationsInContext: 20,
        communitiesInContext: 2,
      },
    ),
    explore: new ExploreGraph(repos),
    communities: new BuildCommunities(
      { graph: repos.graph, communities: repos.communities, summarizer: fakeSummarizer, embedder, ...base },
      {
        minSize: 2,
        maxCommunities: 10,
        relationsPerCommunity: 50,
        entitiesPerCommunity: 20,
        concurrency: 2,
        resolution: 1,
        maxClusterSize: options.maxClusterSize ?? 10,
        maxLevels: 3,
      },
    ),
  };
}

export type Harness = ReturnType<typeof buildHarness>;

/** Ingiere documentos y espera a que la cola termine. */
export async function ingest(h: Harness, docs: readonly { title: string; content: string }[]): Promise<void> {
  for (const doc of docs) await h.submit.execute(doc);
  await h.queue.drain();
}

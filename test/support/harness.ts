import { BuildCommunities } from '../../src/application/communities/build-communities.js';
import { ManageDocuments } from '../../src/application/documents/manage-documents.js';
import { ExploreGraph } from '../../src/application/graph/explore-graph.js';
import { ProcessDocument } from '../../src/application/ingestion/process-document.js';
import { SubmitDocument } from '../../src/application/ingestion/submit-document.js';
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
import { EchoAnswerGenerator, fakeSummarizer, fixedClock, sequentialIds, tripleExtractor } from './fakes.js';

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
    { ...repos, embedder, extractor, ...base },
    {
      chunking: { size: 400, overlap: 40 },
      embeddingBatchSize: 8,
      entityMergeThreshold: options.mergeThreshold ?? 0.97,
      knownEntitiesHint: 20,
      groundingMinSimilarity: 0.85,
    },
  );
  const queue: IngestionQueue = new InProcessQueue((id) => processDocument.execute(id), 1, silentLogger);

  return {
    repos,
    embedder,
    extractor,
    generator,
    queue,
    processDocument,
    submit: new SubmitDocument({ ...repos, queue, hasher: sha256Hasher, ...base }),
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
      { minSize: 2, maxCommunities: 10, relationsPerCommunity: 50, concurrency: 2 },
    ),
  };
}

export type Harness = ReturnType<typeof buildHarness>;

/** Ingiere documentos y espera a que la cola termine. */
export async function ingest(h: Harness, docs: readonly { title: string; content: string }[]): Promise<void> {
  for (const doc of docs) await h.submit.execute(doc);
  await h.queue.drain();
}

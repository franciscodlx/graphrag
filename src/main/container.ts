import Anthropic from '@anthropic-ai/sdk';
import { BuildCommunities } from '../application/communities/build-communities.js';
import { ManageDocuments } from '../application/documents/manage-documents.js';
import { RunEvaluation } from '../application/evaluation/run-evaluation.js';
import { ExploreGraph } from '../application/graph/explore-graph.js';
import { ProcessDocument } from '../application/ingestion/process-document.js';
import { ImportDocument } from '../application/ingestion/import-document.js';
import { SubmitDocument } from '../application/ingestion/submit-document.js';
import { SafeHttpFetcher } from '../infrastructure/importing/safe-http-fetcher.js';
import { DefaultTextExtractor } from '../infrastructure/importing/text-extractor.js';
import { type Embedder } from '../application/ports/ai.js';
import {
  type ChunkRepository,
  type CommunityRepository,
  type DocumentRepository,
  type GraphRepository,
} from '../application/ports/repositories.js';
import { type HealthCheck, type Logger } from '../application/ports/system.js';
import { AnswerQuestion } from '../application/query/answer-question.js';
import {
  HashingEmbedder,
  LocalTransformersEmbedder,
  VoyageEmbedder,
} from '../infrastructure/embeddings/embedders.js';
import { InProcessQueue } from '../infrastructure/jobs/in-process-queue.js';
import { PgBossQueue } from '../infrastructure/jobs/pg-boss-queue.js';
import { IngestionWorker } from '../application/ingestion/ingestion-worker.js';
import { type IngestionHandler, type IngestionQueue } from '../application/ports/jobs.js';
import {
  ClaudeAnswerGenerator,
  ClaudeAnswerJudge,
  ClaudeCommunitySummarizer,
  ClaudeKnowledgeExtractor,
} from '../infrastructure/llm/claude-adapters.js';
import { type ClaudeSettings, ClaudeStructuredClient } from '../infrastructure/llm/claude-client.js';
import { MemoryStore } from '../infrastructure/persistence/memory/memory-store.js';
import { createPool, migrate, PostgresHealthCheck } from '../infrastructure/persistence/postgres/database.js';
import {
  PostgresChunkRepository,
  PostgresCommunityRepository,
  PostgresDocumentRepository,
  PostgresGraphRepository,
} from '../infrastructure/persistence/postgres/postgres-repositories.js';
import { sha256Hasher, systemClock, uuidGenerator } from '../infrastructure/system/system.js';
import { type HttpDependencies } from '../presentation/http/app.js';
import { type AppConfig } from './config.js';

export interface Container {
  readonly http: Omit<HttpDependencies, 'publicDir'>;
  readonly processDocument: ProcessDocument;
  readonly queue: IngestionQueue;
  readonly documents: DocumentRepository;
  /** Evaluación offline (CLI `pnpm eval`); el juez usa el modelo de respuesta. */
  readonly evaluation: RunEvaluation;
  /** Re-encola documentos que quedaron a medias en una ejecución anterior. */
  resumeUnfinished(): Promise<number>;
  close(): Promise<void>;
}

interface Storage {
  documents: DocumentRepository;
  chunks: ChunkRepository;
  graph: GraphRepository;
  communities: CommunityRepository;
  healthChecks: HealthCheck[];
  close(): Promise<void>;
}

/** Composition root: el único lugar que conoce las implementaciones concretas. */
export async function buildContainer(config: AppConfig, logger: Logger): Promise<Container> {
  const embedder = createEmbedder(config, logger);
  const storage = await createStorage(config, embedder.dimension, logger);
  const { documents, chunks, graph, communities } = storage;
  const deps = { ids: uuidGenerator, clock: systemClock, logger };

  // El SDK resuelve credenciales del entorno; los reintentos con backoff los gestiona él.
  const anthropic = new Anthropic({ maxRetries: 4, timeout: 5 * 60_000 });
  const claude = new ClaudeStructuredClient(anthropic, logger.child({ component: 'claude' }));
  const extraction: ClaudeSettings = {
    model: config.extractionModel,
    effort: config.CLAUDE_EXTRACTION_EFFORT,
    maxTokens: 16_000,
    fallbacks: config.CLAUDE_FALLBACKS,
  };
  const answering: ClaudeSettings = {
    model: config.CLAUDE_MODEL,
    effort: config.CLAUDE_ANSWER_EFFORT,
    maxTokens: 16_000,
    fallbacks: config.CLAUDE_FALLBACKS,
  };

  const processDocument = new ProcessDocument(
    {
      documents,
      chunks,
      graph,
      embedder,
      extractor: new ClaudeKnowledgeExtractor(claude, extraction),
      hasher: sha256Hasher,
      ...deps,
    },
    {
      chunking: { size: config.CHUNK_SIZE, overlap: config.CHUNK_OVERLAP },
      embeddingBatchSize: 16,
      entityMergeThreshold: config.ENTITY_MERGE_THRESHOLD,
      knownEntitiesHint: 60,
      groundingMinSimilarity: config.GROUNDING_MIN_SIMILARITY,
    },
  );
  const worker = new IngestionWorker({
    process: processDocument,
    documents,
    clock: systemClock,
    logger: logger.child({ component: 'worker' }),
  });
  const queue = await createQueue(config, (job) => worker.handle(job), logger.child({ component: 'queue' }));

  const submitDocument = new SubmitDocument({ documents, queue, hasher: sha256Hasher, ...deps });
  const importMaxBytes = config.IMPORT_MAX_MB * 1024 * 1024;
  const http: Container['http'] = {
    submitDocument,
    importDocument: new ImportDocument({
      submit: submitDocument,
      extractor: new DefaultTextExtractor(),
      fetcher: new SafeHttpFetcher({
        maxBytes: importMaxBytes,
        timeoutMs: config.IMPORT_TIMEOUT_MS,
        maxRedirects: 5,
        allowPrivateNetworks: config.IMPORT_ALLOW_PRIVATE_NETWORKS,
        userAgent: 'graphrag-importer/0.1',
      }),
      logger: deps.logger,
    }),
    importMaxBytes,
    manageDocuments: new ManageDocuments({ documents, graph, queue, clock: systemClock }),
    answerQuestion: new AnswerQuestion(
      {
        chunks,
        graph,
        communities,
        embedder,
        generator: new ClaudeAnswerGenerator(claude, answering),
        ...deps,
      },
      {
        chunkCandidates: 20,
        chunksInContext: 8,
        seedEntities: 6,
        defaultMaxHops: config.DEFAULT_MAX_HOPS,
        relationCandidates: 200,
        relationsInContext: 40,
        communitiesInContext: 4,
      },
    ),
    exploreGraph: new ExploreGraph({ graph, chunks, communities }),
    buildCommunities: new BuildCommunities(
      {
        graph,
        communities,
        summarizer: new ClaudeCommunitySummarizer(claude, { ...answering, effort: 'low' }),
        embedder,
        ...deps,
      },
      {
        minSize: 3,
        maxCommunities: config.COMMUNITY_MAX_REPORTS,
        relationsPerCommunity: 60,
        entitiesPerCommunity: 40,
        concurrency: 3,
        resolution: config.COMMUNITY_RESOLUTION,
        maxClusterSize: config.COMMUNITY_MAX_CLUSTER_SIZE,
        maxLevels: config.COMMUNITY_MAX_LEVELS,
      },
    ),
    healthChecks: storage.healthChecks,
    logger,
    apiToken: config.API_TOKEN,
    queue,
    info: {
      storage: config.STORAGE_DRIVER,
      queue: {
        driver: config.queueDriver,
        consume: config.queueDriver === 'in-process' || config.QUEUE_CONSUME,
        maxAttempts: config.INGEST_MAX_ATTEMPTS,
      },
      model: config.CLAUDE_MODEL,
      extractionModel: config.extractionModel,
      embeddings: {
        driver: config.EMBEDDINGS_DRIVER,
        model: embedder.modelId,
        dimension: embedder.dimension,
      },
      writeRequiresToken: Boolean(config.API_TOKEN),
      anthropicKeyConfigured: Boolean(config.ANTHROPIC_API_KEY),
    },
  };

  const evaluation = new RunEvaluation(
    {
      answerer: http.answerQuestion,
      judge: new ClaudeAnswerJudge(claude, { ...answering, effort: 'low' }),
      clock: systemClock,
      logger,
    },
    { concurrency: 2 },
  );

  return {
    http,
    processDocument,
    queue,
    documents,
    evaluation,
    async resumeUnfinished() {
      // Con pg-boss los trabajos ya son durables y `exclusive` ignora los que siguen vivos: esto solo
      // recupera documentos sin trabajo (p. ej. creados con la cola en proceso antes de cambiar).
      const ids = await documents.listUnfinished();
      for (const id of ids) await queue.enqueue(id);
      return ids.length;
    },
    async close() {
      await queue.stop();
      await storage.close();
    },
  };
}

async function createQueue(
  config: AppConfig,
  handler: IngestionHandler,
  logger: Logger,
): Promise<IngestionQueue> {
  const retry = { maxAttempts: config.INGEST_MAX_ATTEMPTS };
  if (config.queueDriver === 'in-process') {
    return new InProcessQueue(
      handler,
      {
        concurrency: config.INGEST_CONCURRENCY,
        ...retry,
        retryBaseMs: config.INGEST_RETRY_DELAY_S * 1000,
        retryMaxMs: config.INGEST_RETRY_MAX_DELAY_S * 1000,
      },
      logger,
    );
  }
  return PgBossQueue.start(
    {
      connectionString: config.DATABASE_URL ?? '',
      schema: config.PGBOSS_SCHEMA,
      consume: config.QUEUE_CONSUME,
      concurrency: config.INGEST_CONCURRENCY,
      ...retry,
      retryDelaySeconds: config.INGEST_RETRY_DELAY_S,
      retryDelayMaxSeconds: config.INGEST_RETRY_MAX_DELAY_S,
      expireInSeconds: config.INGEST_JOB_TIMEOUT_S,
      pollingIntervalSeconds: 2,
    },
    handler,
    logger,
  );
}

function createEmbedder(config: AppConfig, logger: Logger): Embedder {
  switch (config.EMBEDDINGS_DRIVER) {
    case 'local':
      return new LocalTransformersEmbedder(
        config.embeddingModel,
        config.EMBEDDING_DIM,
        config.MODELS_CACHE_DIR,
        logger.child({ component: 'embeddings' }),
      );
    case 'voyage':
      return new VoyageEmbedder(config.embeddingModel, config.EMBEDDING_DIM, config.VOYAGE_API_KEY ?? '');
    case 'hashing':
      return new HashingEmbedder(config.EMBEDDING_DIM);
  }
}

async function createStorage(config: AppConfig, dimension: number, logger: Logger): Promise<Storage> {
  if (config.STORAGE_DRIVER === 'memory') {
    const store = new MemoryStore();
    return {
      documents: store.documents,
      chunks: store.chunks,
      graph: store.graph,
      communities: store.communityRepository,
      healthChecks: [],
      close: () => Promise.resolve(),
    };
  }
  const pool = createPool(config.DATABASE_URL ?? '');
  const applied = await migrate(pool, dimension, logger);
  if (applied.length) logger.info('Migraciones aplicadas', { applied });
  return {
    documents: new PostgresDocumentRepository(pool),
    chunks: new PostgresChunkRepository(pool),
    graph: new PostgresGraphRepository(pool),
    communities: new PostgresCommunityRepository(pool),
    healthChecks: [new PostgresHealthCheck(pool)],
    close: () => pool.end(),
  };
}

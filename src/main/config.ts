import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(7600),
    HOST: z.string().default('127.0.0.1'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    LOG_PRETTY: bool.default(false),
    PUBLIC_DIR: z.string().default('public'),
    /** Si se define, las rutas de escritura exigen Bearer token. Obligatorio en producción. */
    API_TOKEN: z.string().min(16).optional(),

    STORAGE_DRIVER: z.enum(['memory', 'postgres']).default('postgres'),
    DATABASE_URL: z.string().optional(),

    ANTHROPIC_API_KEY: z.string().optional(),
    CLAUDE_MODEL: z.string().default('claude-opus-5-5'),
    /** Modelo para la extracción masiva; por defecto el mismo. Más barato: claude-haiku-5-5. */
    CLAUDE_EXTRACTION_MODEL: z.string().optional(),
    CLAUDE_EXTRACTION_EFFORT: effort.default('medium'),
    CLAUDE_ANSWER_EFFORT: effort.default('medium'),
    CLAUDE_FALLBACKS: bool.default(true),

    EMBEDDINGS_DRIVER: z.enum(['local', 'voyage', 'hashing']).default('local'),
    EMBEDDING_MODEL: z.string().optional(),
    EMBEDDING_DIM: z.coerce.number().int().positive().default(384),
    VOYAGE_API_KEY: z.string().optional(),
    MODELS_CACHE_DIR: z.string().default('.data/models'),

    CHUNK_SIZE: z.coerce.number().int().min(200).default(1200),
    CHUNK_OVERLAP: z.coerce.number().int().min(0).default(150),
    INGEST_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
    /** Cola de ingesta (ADR-009). Por defecto pg-boss con Postgres y en proceso con memoria. */
    QUEUE_DRIVER: z.enum(['in-process', 'pg-boss']).optional(),
    /** false ⇒ esta réplica solo encola (API); procesan las réplicas `pnpm worker`. */
    QUEUE_CONSUME: bool.default(true),
    PGBOSS_SCHEMA: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/)
      .default('pgboss'),
    /** Intentos totales por documento ante errores transitorios (1 = sin reintentos). */
    INGEST_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
    /** Espera base del primer reintento; se duplica en cada uno (con jitter) hasta el máximo. */
    INGEST_RETRY_DELAY_S: z.coerce.number().int().min(1).max(3600).default(15),
    INGEST_RETRY_MAX_DELAY_S: z.coerce.number().int().min(1).max(86_400).default(600),
    /** Un trabajo activo más tiempo que esto se da por perdido (réplica caída) y se reintenta. */
    INGEST_JOB_TIMEOUT_S: z.coerce.number().int().min(60).max(86_400).default(1800),
    ENTITY_MERGE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.93),
    /** Similitud mínima para aceptar una cita no literal (ADR-007); 1 = solo citas literales. */
    GROUNDING_MIN_SIMILARITY: z.coerce.number().min(0.75).max(1).default(0.85),
    /** Importación de PDF/DOCX/URL (ADR-008). */
    IMPORT_MAX_MB: z.coerce.number().min(1).max(100).default(20),
    IMPORT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
    /** Solo desarrollo: permite importar URLs de localhost y redes privadas (desactiva la defensa SSRF). */
    IMPORT_ALLOW_PRIVATE_NETWORKS: bool.default(false),
    /** Comunidades jerárquicas con Leiden (ADR-010). γ > 1 ⇒ comunidades más pequeñas. */
    COMMUNITY_RESOLUTION: z.coerce.number().min(0.1).max(10).default(1),
    /** Comunidades con más entidades se subdividen en el nivel siguiente. */
    COMMUNITY_MAX_CLUSTER_SIZE: z.coerce.number().int().min(3).max(1000).default(10),
    COMMUNITY_MAX_LEVELS: z.coerce.number().int().min(1).max(5).default(3),
    /** Tope de informes (una llamada al LLM cada uno) sumando todos los niveles. */
    COMMUNITY_MAX_REPORTS: z.coerce.number().int().min(1).max(500).default(40),
    DEFAULT_MAX_HOPS: z.coerce.number().int().min(1).max(3).default(2),
  })
  .superRefine((env, ctx) => {
    if (env.STORAGE_DRIVER === 'postgres' && !env.DATABASE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'Requerido con STORAGE_DRIVER=postgres',
      });
    }
    if (env.QUEUE_DRIVER === 'pg-boss' && env.STORAGE_DRIVER !== 'postgres') {
      ctx.addIssue({
        code: 'custom',
        path: ['QUEUE_DRIVER'],
        message: 'pg-boss requiere STORAGE_DRIVER=postgres',
      });
    }
    if (env.QUEUE_DRIVER === 'in-process' && !env.QUEUE_CONSUME) {
      ctx.addIssue({
        code: 'custom',
        path: ['QUEUE_CONSUME'],
        message: 'Con la cola en proceso nadie más procesaría los trabajos',
      });
    }
    if (env.EMBEDDINGS_DRIVER === 'voyage' && !env.VOYAGE_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['VOYAGE_API_KEY'],
        message: 'Requerido con EMBEDDINGS_DRIVER=voyage',
      });
    }
    if (env.NODE_ENV === 'production') {
      if (!env.API_TOKEN)
        ctx.addIssue({ code: 'custom', path: ['API_TOKEN'], message: 'Obligatorio en producción' });
      if (env.STORAGE_DRIVER === 'memory') {
        ctx.addIssue({ code: 'custom', path: ['STORAGE_DRIVER'], message: 'En producción usa postgres' });
      }
    }
  });

export type AppConfig = Readonly<
  z.infer<typeof schema> & {
    extractionModel: string;
    embeddingModel: string;
    queueDriver: 'in-process' | 'pg-boss';
  }
>;

const DEFAULT_EMBEDDING_MODEL = {
  local: 'Xenova/multilingual-e5-small',
  voyage: 'voyage-3.5',
  hashing: 'hashing-v1',
} as const;

/** Configuración validada al arrancar (fail fast). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Configuración inválida:\n${issues}`);
  }
  const cfg = parsed.data;
  return {
    ...cfg,
    extractionModel: cfg.CLAUDE_EXTRACTION_MODEL ?? cfg.CLAUDE_MODEL,
    embeddingModel: cfg.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL[cfg.EMBEDDINGS_DRIVER],
    queueDriver: cfg.QUEUE_DRIVER ?? (cfg.STORAGE_DRIVER === 'postgres' ? 'pg-boss' : 'in-process'),
  };
}

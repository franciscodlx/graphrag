import { randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import { z, ZodError } from 'zod';
import { type BuildCommunities } from '../../application/communities/build-communities.js';
import { type ManageDocuments } from '../../application/documents/manage-documents.js';
import { type ExploreGraph } from '../../application/graph/explore-graph.js';
import { type ImportDocument, type ImportResult } from '../../application/ingestion/import-document.js';
import {
  type SubmitDocument,
  type SubmitDocumentResult,
} from '../../application/ingestion/submit-document.js';
import { type IngestionQueue } from '../../application/ports/jobs.js';
import { type HealthCheck, type Logger } from '../../application/ports/system.js';
import { type AnswerQuestion, QUESTION_LIMITS } from '../../application/query/answer-question.js';
import { DOCUMENT_LIMITS } from '../../domain/documents/document.js';
import {
  AuthenticationError,
  ConflictError,
  DomainError,
  ModelRefusalError,
  NotFoundError,
  PayloadTooLargeError,
  ProviderError,
  SourceUnavailableError,
  UnsupportedFormatError,
  ValidationError,
} from '../../domain/shared/errors.js';
import { toContextEvent, toQueryResponse, toSubgraphResponse } from './serializers.js';

/** Cada cuánto se envía un comentario SSE para que proxies y navegadores no corten la conexión. */
const SSE_HEARTBEAT_MS = 15_000;

export interface HttpDependencies {
  readonly submitDocument: SubmitDocument;
  readonly importDocument: ImportDocument;
  /** Tamaño máximo de un fichero subido a `/api/documents/import`. */
  readonly importMaxBytes: number;
  readonly manageDocuments: ManageDocuments;
  readonly answerQuestion: AnswerQuestion;
  readonly exploreGraph: ExploreGraph;
  readonly buildCommunities: BuildCommunities;
  readonly queue: Pick<IngestionQueue, 'stats'>;
  readonly healthChecks: readonly HealthCheck[];
  readonly logger: Logger;
  /** Si se define, las rutas de escritura exigen `Authorization: Bearer <token>`. */
  readonly apiToken: string | undefined;
  readonly publicDir: string;
  readonly info: Record<string, unknown>;
}

const SubmitBody = z.object({
  title: z.string().min(1).max(DOCUMENT_LIMITS.titleMax),
  content: z.string().min(1).max(DOCUMENT_LIMITS.contentMax),
  source: z.string().max(1000).nullish(),
});

const ImportUrlBody = z.object({
  url: z.string().min(1).max(2048),
  title: z.string().min(1).max(DOCUMENT_LIMITS.titleMax).nullish(),
});

const ImportQuery = z.object({
  filename: z.string().min(1).max(255).optional(),
  title: z.string().min(1).max(DOCUMENT_LIMITS.titleMax).optional(),
});

/** Respuesta común de alta/importación: el documento sin su contenido ni hash. */
function documentResponse(result: SubmitDocumentResult | ImportResult): Record<string, unknown> {
  const { content: _c, contentHash: _h, ...document } = result.document;
  return {
    document,
    duplicate: result.duplicate,
    replaced: result.replaced,
    ...('format' in result ? { format: result.format, characters: result.characters } : {}),
  };
}

const QueryBody = z.object({
  question: z.string().min(QUESTION_LIMITS.min).max(QUESTION_LIMITS.max),
  mode: z.enum(['graph', 'hybrid', 'global']).optional(),
  maxHops: z.number().int().min(1).max(QUESTION_LIMITS.maxHops).optional(),
  communityLevel: z.number().int().min(0).max(QUESTION_LIMITS.maxCommunityLevel).optional(),
});

const Uuid = z.uuid();
const idParam = (params: Record<string, unknown>): string => Uuid.parse(params['id']);

export function createApp(deps: HttpDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          'script-src': ["'self'", 'https://cdnjs.cloudflare.com'],
          'connect-src': ["'self'"],
        },
      },
    }),
  );
  app.use(requestContext(deps.logger));
  app.use(express.json({ limit: '2mb' }));

  // --- Salud ------------------------------------------------------------------------
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req, res) => {
    const results = await Promise.all(
      deps.healthChecks.map(async (check) => {
        try {
          await check.check();
          return { name: check.name, ok: true };
        } catch {
          return { name: check.name, ok: false };
        }
      }),
    );
    const ok = results.every((r) => r.ok);
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'degraded', checks: results });
  });

  const write = requireToken(deps.apiToken);
  const api = express.Router();

  api.get('/info', (_req, res) => {
    res.json(deps.info);
  });

  // --- Documentos -------------------------------------------------------------------
  api.post('/documents', write, async (req, res) => {
    const body = SubmitBody.parse(req.body);
    const result = await deps.submitDocument.execute(body);
    res.status(result.duplicate ? 200 : 202).json(documentResponse(result));
  });
  // Fichero en bruto en el cuerpo (PDF, DOCX, HTML, Markdown, texto); nombre y título por query.
  api.post(
    '/documents/import',
    write,
    express.raw({ type: () => true, limit: deps.importMaxBytes }),
    async (req, res) => {
      const query = ImportQuery.parse(req.query);
      const bytes: unknown = req.body;
      if (!(bytes instanceof Buffer) || !bytes.length)
        throw new ValidationError('Envía el fichero en el cuerpo.');
      const result = await deps.importDocument.fromFile({
        bytes: new Uint8Array(bytes),
        mediaType: req.get('content-type') ?? null,
        filename: query.filename ?? null,
        title: query.title ?? null,
      });
      res.status(result.duplicate ? 200 : 202).json(documentResponse(result));
    },
  );
  api.post('/documents/import-url', write, async (req, res) => {
    const result = await deps.importDocument.fromUrl(ImportUrlBody.parse(req.body));
    res.status(result.duplicate ? 200 : 202).json(documentResponse(result));
  });
  api.get('/queue', async (_req, res) => {
    res.json(await deps.queue.stats());
  });
  api.get('/documents', async (_req, res) => {
    res.json({ documents: await deps.manageDocuments.list() });
  });
  api.get('/documents/:id', async (req, res) => {
    const { contentHash: _h, ...document } = await deps.manageDocuments.get(idParam(req.params));
    res.json({ document });
  });
  api.delete('/documents/:id', write, async (req, res) => {
    res.json(await deps.manageDocuments.delete(idParam(req.params)));
  });
  api.post('/documents/:id/retry', write, async (req, res) => {
    await deps.manageDocuments.retry(idParam(req.params));
    res.status(202).json({ status: 'pending' });
  });

  // --- Consultas --------------------------------------------------------------------
  api.post('/query', async (req, res) => {
    const result = await deps.answerQuestion.execute(QueryBody.parse(req.body));
    res.json(toQueryResponse(result));
  });

  /**
   * Misma consulta en streaming (Server-Sent Events sobre POST): `context` → `delta`* → `done`
   * (respuesta final con citas validadas) o `error`. Los errores de validación del cuerpo se
   * responden antes de abrir el stream, como JSON normal. Si el cliente se desconecta se cancela
   * la generación en Claude.
   */
  api.post('/query/stream', async (req, res) => {
    const body = QueryBody.parse(req.body);
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    const send = (event: string, data: unknown): void => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => res.write(': ping\n\n'), SSE_HEARTBEAT_MS);
    try {
      const result = await deps.answerQuestion.execute(body, {
        signal: abort.signal,
        onEvent: (event) => {
          if (event.type === 'delta') send('delta', { text: event.text });
          else send('context', toContextEvent(event));
        },
      });
      send('done', toQueryResponse(result));
    } catch (error) {
      if (!abort.signal.aborted) {
        const { body: payload } = errorResponse(
          error,
          deps.logger,
          res.locals['requestId'] as string | undefined,
        );
        send('error', payload);
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  });

  // --- Grafo ------------------------------------------------------------------------
  api.get('/graph', async (req, res) => {
    const limit = z.coerce.number().int().default(150).parse(req.query['limit']);
    res.json(toSubgraphResponse(await deps.exploreGraph.snapshot(limit)));
  });
  api.get('/graph/stats', async (_req, res) => {
    res.json(await deps.exploreGraph.stats());
  });
  api.get('/entities/:id/neighborhood', async (req, res) => {
    res.json(toSubgraphResponse(await deps.exploreGraph.neighborhood(idParam(req.params))));
  });
  api.get('/communities', async (_req, res) => {
    res.json({ communities: await deps.exploreGraph.communities() });
  });
  api.post('/communities/rebuild', write, async (_req, res) => {
    res.json(await deps.buildCommunities.execute());
  });

  app.use('/api', api);
  app.use(express.static(deps.publicDir, { index: 'index.html', maxAge: '1h' }));
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found', error_description: 'Ruta no encontrada.' });
  });
  app.use(errorHandler(deps.logger));
  return app;
}

function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header('x-request-id');
    const requestId = incoming && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
    res.locals['requestId'] = requestId;
    res.setHeader('x-request-id', requestId);
    const started = performance.now();
    res.on('finish', () => {
      if (req.path === '/healthz') return;
      logger.info('HTTP', {
        requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
      });
    });
    next();
  };
}

function requireToken(token: string | undefined): RequestHandler {
  const expected = token ? Buffer.from(token) : null;
  return (req, _res, next) => {
    if (!expected) {
      next();
      return;
    }
    const provided = Buffer.from(/^Bearer (.+)$/.exec(req.header('authorization') ?? '')?.[1] ?? '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      next(new AuthenticationError('Token de API ausente o inválido.'));
      return;
    }
    next();
  };
}

/** Traducción única de errores a HTTP. Nunca expone detalles internos. */
function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, _req, res, _next) => {
    const { status, body } = errorResponse(error, logger, res.locals['requestId'] as string | undefined);
    res.status(status).json(body);
  };
}

/** Error → (estado HTTP, cuerpo). Compartido por el manejador de Express y el streaming SSE. */
function errorResponse(
  error: unknown,
  logger: Logger,
  requestId: string | undefined,
): { status: number; body: Record<string, unknown> } {
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: 'validation_error',
        error_description: 'Petición inválida.',
        details: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        requestId,
      },
    };
  }
  if (isBodyParserError(error)) {
    return {
      status: error.status,
      body: { error: 'invalid_body', error_description: error.message, requestId },
    };
  }
  if (error instanceof DomainError) {
    if (error instanceof ProviderError)
      logger.warn('Fallo de proveedor', { requestId, error: error.message });
    return {
      status: statusOf(error),
      body: {
        error: error.code,
        error_description: error.message,
        ...(error instanceof ModelRefusalError ? { category: error.category } : {}),
        requestId,
      },
    };
  }
  logger.error('Error no controlado', {
    requestId,
    error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
  });
  return { status: 500, body: { error: 'internal_error', error_description: 'Error interno.', requestId } };
}

function statusOf(error: DomainError): number {
  if (error instanceof ValidationError) return 400;
  if (error instanceof AuthenticationError) return 401;
  if (error instanceof NotFoundError) return 404;
  if (error instanceof ConflictError) return 409;
  if (error instanceof ModelRefusalError) return 422;
  if (error instanceof ProviderError || error instanceof SourceUnavailableError) return 502;
  if (error instanceof UnsupportedFormatError) return 415;
  if (error instanceof PayloadTooLargeError) return 413;
  return 400;
}

function isBodyParserError(error: unknown): error is { status: number; message: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    'status' in error &&
    typeof (error as { status: unknown }).status === 'number'
  );
}

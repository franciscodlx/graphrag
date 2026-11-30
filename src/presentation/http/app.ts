import { randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import { z, ZodError } from 'zod';
import { type BuildCommunities } from '../../application/communities/build-communities.js';
import { type ManageDocuments } from '../../application/documents/manage-documents.js';
import { type ExploreGraph } from '../../application/graph/explore-graph.js';
import { type SubmitDocument } from '../../application/ingestion/submit-document.js';
import { type HealthCheck, type Logger } from '../../application/ports/system.js';
import { type AnswerQuestion, QUESTION_LIMITS } from '../../application/query/answer-question.js';
import { DOCUMENT_LIMITS } from '../../domain/documents/document.js';
import {
  AuthenticationError,
  ConflictError,
  DomainError,
  ModelRefusalError,
  NotFoundError,
  ProviderError,
  ValidationError,
} from '../../domain/shared/errors.js';
import { toQueryResponse, toSubgraphResponse } from './serializers.js';

export interface HttpDependencies {
  readonly submitDocument: SubmitDocument;
  readonly manageDocuments: ManageDocuments;
  readonly answerQuestion: AnswerQuestion;
  readonly exploreGraph: ExploreGraph;
  readonly buildCommunities: BuildCommunities;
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

const QueryBody = z.object({
  question: z.string().min(QUESTION_LIMITS.min).max(QUESTION_LIMITS.max),
  mode: z.enum(['graph', 'hybrid', 'global']).optional(),
  maxHops: z.number().int().min(1).max(QUESTION_LIMITS.maxHops).optional(),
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
    const { content: _c, contentHash: _h, ...document } = result.document;
    res
      .status(result.duplicate ? 200 : 202)
      .json({ document, duplicate: result.duplicate, replaced: result.replaced });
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
    const requestId = res.locals['requestId'] as string | undefined;
    if (error instanceof ZodError) {
      res.status(400).json({
        error: 'validation_error',
        error_description: 'Petición inválida.',
        details: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        requestId,
      });
      return;
    }
    if (isBodyParserError(error)) {
      res.status(error.status).json({ error: 'invalid_body', error_description: error.message, requestId });
      return;
    }
    if (error instanceof DomainError) {
      if (error instanceof ProviderError)
        logger.warn('Fallo de proveedor', { requestId, error: error.message });
      res.status(statusOf(error)).json({
        error: error.code,
        error_description: error.message,
        ...(error instanceof ModelRefusalError ? { category: error.category } : {}),
        requestId,
      });
      return;
    }
    logger.error('Error no controlado', {
      requestId,
      error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
    });
    res.status(500).json({ error: 'internal_error', error_description: 'Error interno.', requestId });
  };
}

function statusOf(error: DomainError): number {
  if (error instanceof ValidationError) return 400;
  if (error instanceof AuthenticationError) return 401;
  if (error instanceof NotFoundError) return 404;
  if (error instanceof ConflictError) return 409;
  if (error instanceof ModelRefusalError) return 422;
  if (error instanceof ProviderError) return 502;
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

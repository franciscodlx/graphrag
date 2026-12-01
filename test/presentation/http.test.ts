import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { type AnswerGenerator } from '../../src/application/ports/ai.js';
import { type HealthCheck } from '../../src/application/ports/system.js';
import { ProviderError } from '../../src/domain/shared/errors.js';
import { silentLogger } from '../../src/infrastructure/logging/pino-logger.js';
import { createApp } from '../../src/presentation/http/app.js';
import { DOCS } from '../support/corpus.js';
import { buildHarness } from '../support/harness.js';

const TOKEN = 'test-token-0123456789';

function app(options: { token?: string; healthy?: boolean; generator?: AnswerGenerator } = {}) {
  const h = buildHarness(options.generator ? { generator: options.generator } : {});
  const publicDir = mkdtempSync(join(tmpdir(), 'graphrag-public-'));
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>GraphRAG</title>');
  const health: HealthCheck = {
    name: 'db',
    check: () => (options.healthy === false ? Promise.reject(new Error('down')) : Promise.resolve()),
  };
  const server = createApp({
    submitDocument: h.submit,
    manageDocuments: h.manage,
    answerQuestion: h.answer,
    exploreGraph: h.explore,
    buildCommunities: h.communities,
    healthChecks: [health],
    logger: silentLogger,
    apiToken: options.token,
    publicDir,
    info: { storage: 'memory' },
  });
  return { h, server };
}

describe('API HTTP', () => {
  it('ingesta → consulta con citas a relaciones y subgrafo', async () => {
    const { h, server } = app();
    for (const doc of Object.values(DOCS)) {
      const res = await request(server).post('/api/documents').send(doc);
      expect(res.status).toBe(202);
      expect(res.body.document).not.toHaveProperty('content');
    }
    await h.queue.drain();

    const list = await request(server).get('/api/documents');
    expect(list.body.documents.map((d: { status: string }) => d.status)).toEqual(['ready', 'ready', 'ready']);

    const query = await request(server)
      .post('/api/query')
      .send({ question: '¿Qué proveedor está detrás del incidente INC-2291?' });
    expect(query.status).toBe(200);
    const relation = query.body.citations.find((c: { kind: string }) => c.kind === 'relation');
    expect(relation).toMatchObject({ statement: expect.stringContaining('-['), evidence: expect.any(Array) });
    expect(relation.evidence[0]).toHaveProperty('quote');
    expect(query.body.subgraph.nodes.length).toBeGreaterThan(0);

    const graph = await request(server).get('/api/graph?limit=10');
    expect(graph.body.edges.length).toBe(4);
    const node = graph.body.nodes[0];
    const hood = await request(server).get(`/api/entities/${node.id}/neighborhood`);
    expect(hood.status).toBe(200);

    expect((await request(server).get('/api/graph/stats')).body).toMatchObject({ relations: 4, chunks: 3 });
    expect((await request(server).post('/api/communities/rebuild')).body).toMatchObject({ communities: 1 });
    expect((await request(server).get('/api/communities')).body.communities).toHaveLength(1);
  });

  it('reenviar el mismo contenido responde 200 con duplicate=true', async () => {
    const { server } = app();
    await request(server).post('/api/documents').send(DOCS.org);
    const again = await request(server).post('/api/documents').send(DOCS.org);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
  });

  it('valida la entrada y traduce errores de dominio', async () => {
    const { server } = app();
    const bad = await request(server).post('/api/query').send({ question: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('validation_error');
    expect(bad.body.requestId).toBeDefined();

    expect((await request(server).post('/api/documents').send({ title: 'T', content: 'corto' })).status).toBe(
      400,
    );
    expect((await request(server).get('/api/documents/no-es-uuid')).status).toBe(400);
    expect((await request(server).get('/api/documents/7f1c0d5e-1111-4111-8111-111111111111')).status).toBe(
      404,
    );
    expect((await request(server).get('/api/nada')).status).toBe(404);
    const malformed = await request(server)
      .post('/api/query')
      .set('content-type', 'application/json')
      .send('{"question": ');
    expect(malformed.status).toBe(400);
  });

  it('con API_TOKEN, las escrituras exigen Bearer y las lecturas no', async () => {
    const { server } = app({ token: TOKEN });
    expect((await request(server).post('/api/documents').send(DOCS.org)).status).toBe(401);
    expect(
      (
        await request(server)
          .post('/api/documents')
          .set('authorization', 'Bearer otro-token-xxxxxxxx')
          .send(DOCS.org)
      ).status,
    ).toBe(401);
    expect(
      (await request(server).post('/api/documents').set('authorization', `Bearer ${TOKEN}`).send(DOCS.org))
        .status,
    ).toBe(202);
    expect((await request(server).get('/api/documents')).status).toBe(200);
  });

  it('salud, disponibilidad, cabeceras de seguridad y estáticos', async () => {
    const healthy = app().server;
    expect((await request(healthy).get('/healthz')).body).toEqual({ status: 'ok' });
    const ready = await request(healthy).get('/readyz');
    expect(ready.status).toBe(200);
    expect(ready.headers['x-request-id']).toBeDefined();
    expect(ready.headers['content-security-policy']).toContain('cdnjs.cloudflare.com');
    expect((await request(healthy).get('/')).text).toContain('GraphRAG');
    expect((await request(healthy).get('/api/info')).body).toEqual({ storage: 'memory' });

    const degraded = await request(app({ healthy: false }).server).get('/readyz');
    expect(degraded.status).toBe(503);
    expect(degraded.body.checks).toEqual([{ name: 'db', ok: false }]);
  });

  describe('streaming SSE', () => {
    interface SseData {
      text?: string;
      answer?: string;
      citations?: unknown[];
      subgraph?: { nodes: unknown[] };
      error?: string;
    }

    /** Parte el cuerpo SSE en eventos {event, data}; ignora comentarios (heartbeat). */
    const events = (text: string) =>
      text
        .split('\n\n')
        .filter((block) => block.startsWith('event: '))
        .map((block) => {
          const [eventLine = '', dataLine = ''] = block.split('\n');
          return { event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) as SseData };
        });

    it('emite context → delta* → done con la respuesta validada', async () => {
      const { h, server } = app();
      for (const doc of Object.values(DOCS)) await request(server).post('/api/documents').send(doc);
      await h.queue.drain();

      const res = await request(server)
        .post('/api/query/stream')
        .send({ question: '¿Qué proveedor está detrás del incidente INC-2291?' });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/event-stream/);
      const received = events(res.text);
      expect(received[0]?.event).toBe('context');
      expect(received[0]?.data.subgraph?.nodes.length).toBeGreaterThan(0);
      expect(received.at(-1)?.event).toBe('done');
      const deltas = received.filter((e) => e.event === 'delta');
      expect(deltas.length).toBeGreaterThan(1);
      const done = received.at(-1)?.data;
      expect(deltas.map((d) => d.data.text).join('')).toBe(done?.answer);
      expect(done?.citations?.length).toBeGreaterThan(0);
    });

    it('valida el cuerpo antes de abrir el stream', async () => {
      const { server } = app();
      const res = await request(server).post('/api/query/stream').send({ question: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_error');
    });

    it('un fallo durante la generación llega como evento error', async () => {
      const generator: AnswerGenerator = {
        answer: () => Promise.reject(new ProviderError('Anthropic no responde.')),
      };
      const { h, server } = app({ generator });
      await request(server).post('/api/documents').send(DOCS.incident);
      await h.queue.drain();
      const res = await request(server).post('/api/query/stream').send({ question: 'INC-2291 firmware' });
      const received = events(res.text);
      expect(received.map((e) => e.event)).toEqual(['context', 'error']);
      expect(received[1]?.data).toMatchObject({
        error: 'provider_error',
        error_description: 'Anthropic no responde.',
      });
    });
  });
});

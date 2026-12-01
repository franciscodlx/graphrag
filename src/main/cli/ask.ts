/**
 * Pregunta por línea de comandos (respuesta en streaming):
 * `pnpm ask "¿…?" [--mode graph|hybrid|global] [--hops 2] [--level 0]`.
 * `pnpm communities` reconstruye la jerarquía de comunidades (necesaria para --mode global);
 * `--level` elige el nivel (0 = temas amplios); sin él, todos.
 */
import { parseArgs } from 'node:util';
import { type QueryMode } from '../../application/query/answer-question.js';
import { createPino, PinoLogger } from '../../infrastructure/logging/pino-logger.js';
import { loadConfig } from '../config.js';
import { buildContainer } from '../container.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    mode: { type: 'string', default: 'graph' },
    hops: { type: 'string' },
    level: { type: 'string' },
    communities: { type: 'boolean', default: false },
  },
});

const config = loadConfig();
const logger = new PinoLogger(createPino(config.LOG_LEVEL === 'info' ? 'warn' : config.LOG_LEVEL, true));
const container = await buildContainer(config, logger);

try {
  if (values.communities) {
    const built = await container.http.buildCommunities.execute();
    console.log(
      `${built.communities} comunidades resumidas (${built.detected} detectadas) · por nivel: ` +
        built.levels.map((n, level) => `nivel ${level}: ${n}`).join(', '),
    );
    const all = await container.http.exploreGraph.communities();
    const childrenOf = (parentId: string | null) => all.filter((c) => c.parentId === parentId);
    const print = (parentId: string | null, indent: string): void => {
      for (const c of childrenOf(parentId)) {
        console.log(`${indent}• [N${c.level}] ${c.title} (${c.entityIds.length} entidades)`);
        print(c.id, `${indent}    `);
      }
    };
    print(null, '');
  } else {
    const question = positionals.join(' ');
    process.stdout.write('\n');
    // La respuesta se imprime según la genera Claude (streaming).
    const result = await container.http.answerQuestion.execute(
      {
        question,
        mode: values.mode as QueryMode,
        ...(values.hops ? { maxHops: Number(values.hops) } : {}),
        ...(values.level ? { communityLevel: Number(values.level) } : {}),
      },
      {
        onEvent: (event) => {
          if (event.type === 'delta') process.stdout.write(event.text);
        },
      },
    );
    process.stdout.write('\n\n');
    if (result.invalidCitations.length) {
      console.log(`(citas inexistentes eliminadas de la respuesta: ${result.invalidCitations.join(', ')})\n`);
    }
    if (result.note) console.log(`(nota: ${result.note})\n`);
    for (const c of result.citations) {
      if (c.kind === 'relation') {
        console.log(`[${c.label}] ${c.source.name} -[${c.relation.type}]-> ${c.target.name}`);
        for (const e of c.relation.evidence) console.log(`      “${e.quote}” — ${e.documentTitle}`);
      } else if (c.kind === 'chunk') {
        console.log(`[${c.label}] fragmento de «${c.chunk.documentTitle}»`);
      } else {
        console.log(`[${c.label}] comunidad (nivel ${c.community.level}): ${c.community.title}`);
      }
    }
    console.log(
      `\nmodo=${result.mode} contexto=${JSON.stringify(result.contextSize)} tiempos=${JSON.stringify(result.timings)}`,
    );
  }
} finally {
  await container.close();
}

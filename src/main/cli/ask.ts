/**
 * Pregunta por línea de comandos (respuesta en streaming):
 * `pnpm ask "¿…?" [--mode graph|hybrid|global] [--hops 2]`.
 * `pnpm communities` reconstruye las comunidades (necesario para --mode global).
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
    communities: { type: 'boolean', default: false },
  },
});

const config = loadConfig();
const logger = new PinoLogger(createPino(config.LOG_LEVEL === 'info' ? 'warn' : config.LOG_LEVEL, true));
const container = await buildContainer(config, logger);

try {
  if (values.communities) {
    console.log(await container.http.buildCommunities.execute());
  } else {
    const question = positionals.join(' ');
    process.stdout.write('\n');
    // La respuesta se imprime según la genera Claude (streaming).
    const result = await container.http.answerQuestion.execute(
      {
        question,
        mode: values.mode as QueryMode,
        ...(values.hops ? { maxHops: Number(values.hops) } : {}),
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
        console.log(`[${c.label}] comunidad: ${c.community.title}`);
      }
    }
    console.log(
      `\nmodo=${result.mode} contexto=${JSON.stringify(result.contextSize)} tiempos=${JSON.stringify(result.timings)}`,
    );
  }
} finally {
  await container.close();
}

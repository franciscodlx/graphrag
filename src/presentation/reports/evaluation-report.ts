import { type EvaluationReport } from '../../application/evaluation/run-evaluation.js';
import { type ScoreSummary } from '../../domain/evaluation/evaluation.js';

const pct = (x: number): string => `${Math.round(x * 100)}%`;
const signed = (x: number): string => `${x >= 0 ? '+' : ''}${Math.round(x * 100)} pp`;
/** Las celdas Markdown no admiten `|` ni saltos de línea. */
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

function summaryRow(name: string, s: ScoreSummary): string {
  return [
    name,
    `${s.passed}/${s.cases} (${pct(s.passRate)})`,
    pct(s.factRecall),
    pct(s.sourceRecall),
    pct(s.citationValidity),
    s.faithfulness === null ? '—' : pct(s.faithfulness),
    String(s.errors),
    `${s.p50LatencyMs} / ${s.p95LatencyMs}`,
  ].join(' | ');
}

const SUMMARY_HEADER =
  '| Modo | Superados | Hechos | Fuentes | Citas válidas | Fidelidad | Errores | Latencia p50/p95 (ms) |\n' +
  '|---|---|---|---|---|---|---|---|';

/** Informe legible para revisar a mano o adjuntar a un PR. */
export function renderEvaluationMarkdown(report: EvaluationReport): string {
  const lines: string[] = [
    '# Evaluación GraphRAG',
    '',
    `${report.cases.length} casos · modos ${report.modes.join(', ')} · juez ${report.judged ? 'sí' : 'no'} · ` +
      `${report.startedAt} → ${report.finishedAt}`,
    '',
    `Umbrales: hechos ≥ ${pct(report.thresholds.minFactRecall)}, fuentes ≥ ${pct(report.thresholds.minSourceRecall)}` +
      (report.judged ? `, fidelidad ≥ ${pct(report.thresholds.minFaithfulness)}` : ''),
    '',
    '## Resumen',
    '',
    SUMMARY_HEADER,
    ...report.modes.map((m) => {
      const s = report.summary[m];
      return s ? `| ${summaryRow(m, s)} |` : '';
    }),
  ];

  if (report.comparisons.length) {
    lines.push('', '## Comparación', '');
    for (const c of report.comparisons) {
      lines.push(
        `- **${c.candidate} vs ${c.baseline}**: superados ${signed(c.passRateDelta)}, hechos ${signed(c.factRecallDelta)}. ` +
          `Gana en ${c.wins.length} (${c.wins.join(', ') || '—'}), pierde en ${c.losses.length} ` +
          `(${c.losses.join(', ') || '—'}), empata en ${c.ties}.`,
      );
    }
  }

  lines.push('', '## Por categoría', '', SUMMARY_HEADER.replace('| Modo |', '| Categoría · modo |'));
  for (const [category, perMode] of Object.entries(report.byCategory)) {
    for (const mode of report.modes) {
      const s = perMode[mode];
      if (s) lines.push(`| ${summaryRow(`${category} · ${mode}`, s)} |`);
    }
  }

  lines.push('', '## Casos', '');
  lines.push(`| Caso | Categoría | ${report.modes.join(' | ')} |`);
  lines.push(`|---|---|${report.modes.map(() => '---').join('|')}|`);
  report.cases.forEach((c, i) => {
    const cells = report.modes.map((m) => {
      const run = report.runs[m]?.[i];
      if (!run) return '—';
      if (run.error) return `💥 ${cell(run.error)}`;
      if (run.score?.passed) return '✅';
      return `❌ ${cell(run.score?.failures.join('; ') ?? '')}`;
    });
    lines.push(`| ${c.id} | ${c.category} | ${cells.join(' | ')} |`);
  });

  lines.push('', '## Respuestas', '');
  report.cases.forEach((c, i) => {
    lines.push(`### ${c.id} — ${c.question}`, '');
    for (const m of report.modes) {
      const run = report.runs[m]?.[i];
      if (!run) continue;
      const used = run.effectiveMode && run.effectiveMode !== m ? ` (usó ${run.effectiveMode})` : '';
      lines.push(`**${m}${used}**${run.score?.passed ? ' ✅' : ' ❌'}`, '');
      lines.push(run.error ? `> Error: ${run.error}` : (run.answer ?? '').replace(/^/gm, '> '), '');
      if (run.unsupportedClaims.length) {
        lines.push(`Sin respaldo según el juez: ${run.unsupportedClaims.join(' · ')}`, '');
      }
    }
  });
  return lines.join('\n');
}

/**
 * HTML → texto con estructura Markdown ligera (encabezados `#`, listas `-`, tablas con `|`). Se usa
 * para páginas web (tras Readability) y para DOCX (mammoth produce HTML). Mantener encabezados y
 * párrafos ayuda al fragmentador a cortar por límites naturales.
 */
const BLOCKS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'HEADER',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'THEAD',
  'UL',
]);
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'OBJECT', 'CANVAS']);

export function htmlNodeToText(root: Node): string {
  const out: string[] = [];
  const inline = (node: Node): string => {
    // En HTML los saltos de línea del código fuente son espacios; solo <br> rompe línea.
    if (node.nodeType === 3) return (node.textContent ?? '').replace(/\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    const el = node as Element;
    if (SKIP.has(el.tagName)) return '';
    if (el.tagName === 'BR') return '\n';
    return [...el.childNodes].map(inline).join('');
  };
  const flat = (text: string): string =>
    text
      .replace(/[ \t\r\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim();

  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const t = flat((node.textContent ?? '').replace(/\s+/g, ' '));
      if (t) out.push(t);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    const el = node as Element;
    // Document y DocumentFragment no tienen tagName.
    const tag = el.tagName as string | undefined;
    if (tag && SKIP.has(tag)) return;
    const heading = tag ? /^H([1-6])$/.exec(tag) : null;
    if (heading) {
      const t = flat(inline(el)).replace(/\n/g, ' ');
      if (t) out.push(`\n\n${'#'.repeat(Number(heading[1]))} ${t}\n\n`);
      return;
    }
    if (tag === 'LI') {
      const t = flat(inline(el)).replace(/\n/g, ' ');
      if (t) out.push(`\n- ${t}`);
      return;
    }
    if (tag === 'TR') {
      const cells = [...el.children].map((c) => flat(inline(c)).replace(/\n/g, ' '));
      if (cells.some(Boolean)) out.push(`\n| ${cells.join(' | ')} |`);
      return;
    }
    if (tag === 'P' || tag === 'PRE' || tag === 'DT' || tag === 'DD' || tag === 'FIGCAPTION') {
      const t = flat(inline(el));
      if (t) out.push(`\n\n${t}\n\n`);
      return;
    }
    const block = tag !== undefined && BLOCKS.has(tag);
    if (block) out.push('\n\n');
    for (const child of node.childNodes) walk(child);
    if (block) out.push('\n\n');
  };

  walk(root);
  return out
    .join(' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim();
}

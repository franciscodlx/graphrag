// Cliente de la API de GraphRAG. Sin framework y sin innerHTML: todo el texto que viene de los
// documentos se inserta con textContent, así un documento malicioso no puede inyectar HTML.

const $ = (selector) => document.querySelector(selector);

const EXAMPLES = [
  '¿Qué proveedor está detrás del incidente que afectó al cliente piloto del Proyecto Aurora?',
  '¿Quién firmó el contrato con el proveedor cuyo firmware causó el INC-2291 y qué decidió el comité?',
  '¿Qué relación hay entre Diego Ramos y Sensoria Ltda.?',
  '¿Cuáles son los principales riesgos de Nébula Biotech?',
];

const TYPE_COLORS = {
  PERSON: '#e11d48',
  ORGANIZATION: '#2563eb',
  TEAM: '#0891b2',
  PROJECT: '#7c3aed',
  PRODUCT: '#ea580c',
  SYSTEM: '#0d9488',
  EVENT: '#ca8a04',
  LOCATION: '#16a34a',
  DOCUMENT: '#64748b',
};

const state = { info: null, token: null, cy: null, lastQuery: null };

// --- API ------------------------------------------------------------------------------

/** `body` se envía como JSON; `file` (Blob/File) se envía en bruto con su tipo. */
async function api(path, { method = 'GET', body, file } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (file) headers['content-type'] = file.type || 'application/octet-stream';
  if (method !== 'GET' && state.token) headers.authorization = `Bearer ${state.token}`;
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: file ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.info?.writeRequiresToken) {
    state.token = prompt('Esta instancia exige API_TOKEN para escribir:') ?? null;
    if (state.token) return api(path, { method, body, file });
  }
  if (!res.ok) throw new Error(data.error_description ?? `Error ${res.status}`);
  return data;
}

// --- Helpers DOM ----------------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

const STATUS_LABEL = { pending: 'en cola', processing: 'procesando', ready: 'listo', failed: 'error' };

// --- Estadísticas y documentos ---------------------------------------------------------

async function refreshStats() {
  const [s, q] = await Promise.all([api('/graph/stats'), api('/queue').catch(() => null)]);
  const items = [
    ['Fragmentos', s.chunks],
    ['Entidades', s.entities],
    ['Relaciones', s.relations],
    ['Citas', s.evidence],
    ['Comunidades', s.communities],
  ];
  // Cola de ingesta: solo si hay algo que contar (en cola, reintentando, activos o descartados).
  if (q && q.queued + q.active + q.dead > 0) {
    const parts = [`${q.active} activos`, `${q.queued} en cola`];
    if (q.retrying) parts.push(`${q.retrying} reintentando`);
    if (q.dead) parts.push(`${q.dead} descartados`);
    items.push(['Cola', parts.join(' · ')]);
  }
  $('#stats').replaceChildren(...items.map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v))));
}

let pollTimer = null;
async function refreshDocuments() {
  const { documents } = await api('/documents');
  $('#doc-list').replaceChildren(
    ...documents.map((d) =>
      el(
        'li',
        {},
        el('strong', {}, d.title),
        el('span', { class: `badge ${d.status}` }, STATUS_LABEL[d.status] ?? d.status),
        el(
          'span',
          { class: 'meta' },
          d.stats
            ? `${d.stats.chunks} fragmentos · ${d.stats.entities} entidades · ${d.stats.relations} relaciones` +
                (d.stats.ungroundedRelations
                  ? ` · ${d.stats.ungroundedRelations} descartadas sin cita`
                  : '') +
                (d.stats.fuzzyGroundedRelations
                  ? ` · ${d.stats.fuzzyGroundedRelations} con cita aproximada`
                  : '') +
                (d.stats.reusedChunks
                  ? ` · ${d.stats.reusedChunks} fragmentos reaprovechados, ${d.stats.extractedChunks ?? 0} extraídos`
                  : '') +
                ` · ${(d.stats.durationMs / 1000).toFixed(1)} s`
            : (d.error ?? 'Esperando procesamiento…'),
        ),
        d.status === 'failed'
          ? el('button', { class: 'secondary', type: 'button', onclick: () => retry(d.id) }, 'Reintentar')
          : null,
      ),
    ),
  );
  const busy = documents.some((d) => d.status === 'pending' || d.status === 'processing');
  clearTimeout(pollTimer);
  if (busy) pollTimer = setTimeout(() => void refreshAll(), 2000);
  return busy;
}

async function refreshAll() {
  const busy = await refreshDocuments();
  await refreshStats();
  if (!busy && !state.lastQuery) await showSnapshot();
}

/** Árbol de comunidades: cada nodo es un <details> con su informe y sus subcomunidades. */
async function refreshCommunities() {
  const { communities } = await api('/communities');
  const childrenOf = (parentId) =>
    communities.filter((c) => (c.parentId ?? null) === parentId).sort((a, b) => b.rank - a.rank);
  const render = (parentId) => {
    const items = childrenOf(parentId).map((c) => {
      const children = render(c.id);
      return el(
        'li',
        {},
        el(
          'details',
          {},
          el(
            'summary',
            {},
            el('span', { class: 'level' }, `N${c.level}`),
            ' ',
            c.title,
            ' ',
            el('span', { class: 'muted' }, `· ${c.entityIds.length} entidades`),
          ),
          el('p', {}, c.summary),
          children,
        ),
      );
    });
    return items.length ? el('ul', { class: 'tree' }, items) : null;
  };
  const counts = communities.reduce((acc, c) => ((acc[c.level] = (acc[c.level] ?? 0) + 1), acc), []);
  $('#communities summary').textContent = communities.length
    ? `Jerarquía de comunidades (${[...counts].map((n, level) => `N${level}: ${n ?? 0}`).join(' · ')})`
    : 'Jerarquía de comunidades';
  $('#community-tree').replaceChildren(
    render(null) ?? el('p', { class: 'muted' }, 'Aún no hay comunidades: pulsa «Reconstruir comunidades».'),
  );
}

async function retry(id) {
  await api(`/documents/${id}/retry`, { method: 'POST' });
  await refreshAll();
}

async function submitDocuments(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $('#doc-status');
  const button = form.querySelector('button[type=submit]');
  const files = [...form.file.files];
  // Con ficheros no hace falta título ni contenido: el servidor extrae el texto (PDF, DOCX, HTML…).
  if (!files.length && !form.reportValidity()) return;
  button.disabled = true;
  try {
    let queued = 0;
    const total = files.length || 1;
    if (files.length) {
      for (const [i, file] of files.entries()) {
        status.textContent = `Subiendo ${i + 1}/${total}: ${file.name}…`;
        const r = await api(`/documents/import?filename=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          file,
        });
        if (!r.duplicate) queued++;
      }
    } else {
      const r = await api('/documents', {
        method: 'POST',
        body: { title: form.title.value, content: form.content.value },
      });
      if (!r.duplicate) queued++;
    }
    status.textContent = `${queued} encolado(s), ${total - queued} sin cambios.`;
    form.reset();
    await refreshAll();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function importUrl(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $('#doc-status');
  const button = form.querySelector('button[type=submit]');
  if (!form.reportValidity()) return;
  button.disabled = true;
  status.textContent = 'Descargando…';
  try {
    const r = await api('/documents/import-url', { method: 'POST', body: { url: form.url.value } });
    status.textContent = r.duplicate
      ? `Sin cambios: «${r.document.title}» ya estaba ingerido.`
      : `${r.replaced ? 'Reemplazado' : 'Encolado'}: «${r.document.title}» (${r.format}, ${r.characters} caracteres).`;
    form.reset();
    await refreshAll();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

// --- Preguntas ------------------------------------------------------------------------

/**
 * Consulta en streaming: POST + Server-Sent Events leídos con fetch (EventSource solo admite GET).
 * Llama a `handlers[evento](datos)` por cada evento recibido.
 */
async function streamQuery(body, handlers, signal) {
  const res = await fetch('/api/query/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error_description ?? `Error ${res.status}`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (data) handlers[event]?.(JSON.parse(data));
    }
  }
}

let inFlight = null;

async function ask(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type=submit]');
  const answer = $('#answer');
  inFlight?.abort(); // una pregunta nueva cancela la anterior (y su generación en el servidor)
  const controller = new AbortController();
  inFlight = controller;
  button.disabled = true;
  answer.hidden = false;
  answer.setAttribute('aria-busy', 'true');
  answer.replaceChildren(el('p', { class: 'muted' }, 'Recuperando contexto…'));
  $('#citations').replaceChildren();
  let text = '';
  let settled = false; // llegó `done` o `error`
  try {
    await streamQuery(
      {
        question: form.question.value,
        mode: form.mode.value,
        maxHops: Number(form.maxHops.value),
        ...(form.mode.value === 'global' && form.communityLevel.value !== ''
          ? { communityLevel: Number(form.communityLevel.value) }
          : {}),
      },
      {
        context: (c) => {
          renderGraph(c.subgraph, `Subgrafo recuperado (${c.mode}).`);
          answer.replaceChildren(
            el(
              'p',
              { class: 'muted' },
              `Contexto: ${c.contextSize.relations} relaciones, ${c.contextSize.chunks} fragmentos · generando…`,
            ),
          );
        },
        delta: ({ text: piece }) => {
          text += piece;
          // Borrador: las citas aún no están validadas, se pintan sin enlace hasta `done`.
          const blocks = renderMarkdown(text, new Map());
          const caret = el('span', { class: 'caret', 'aria-hidden': 'true' });
          const last = blocks.at(-1);
          if (last?.tagName === 'P') last.append(caret);
          else blocks.push(caret);
          answer.replaceChildren(...blocks);
        },
        done: (result) => {
          settled = true;
          state.lastQuery = result;
          renderAnswer(result);
          renderGraph(result.subgraph, `Subgrafo usado para responder (${result.mode}).`);
          highlightCited(result);
        },
        error: (e) => {
          settled = true;
          answer.replaceChildren(el('p', { class: 'note' }, e.error_description ?? 'Error al responder.'));
        },
      },
      controller.signal,
    );
    if (!settled) answer.append(el('p', { class: 'note' }, 'La conexión se cortó: respuesta incompleta.'));
  } catch (error) {
    if (error.name !== 'AbortError') answer.replaceChildren(el('p', { class: 'note' }, error.message));
  } finally {
    if (inFlight === controller) {
      inFlight = null;
      button.disabled = false;
      answer.removeAttribute('aria-busy');
    }
  }
}

/** Markdown mínimo y seguro: párrafos, listas, **negrita** y chips de cita [R1, C2]. */
function renderMarkdown(text, citationsByLabel) {
  const blocks = [];
  let list = null;
  for (const line of text.split('\n')) {
    const bullet = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (bullet) {
      list ??= el(/^\s*\d/.test(line) ? 'ol' : 'ul');
      list.append(el('li', {}, inline(bullet[1], citationsByLabel)));
      continue;
    }
    if (list) {
      blocks.push(list);
      list = null;
    }
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    if (heading) blocks.push(el('p', {}, el('strong', {}, heading[1])));
    else if (line.trim()) blocks.push(el('p', {}, inline(line, citationsByLabel)));
  }
  if (list) blocks.push(list);
  return blocks;
}

function inline(text, citationsByLabel) {
  const nodes = [];
  const pattern = /\*\*(.+?)\*\*|\[((?:[RCK]\d+)(?:\s*,\s*[RCK]\d+)*)\]/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    nodes.push(text.slice(last, match.index));
    if (match[1]) nodes.push(el('strong', {}, match[1]));
    else {
      for (const label of match[2].split(',').map((l) => l.trim())) {
        const citation = citationsByLabel.get(label);
        nodes.push(
          el(
            'button',
            {
              type: 'button',
              class: 'cite',
              title: citation?.statement ?? citation?.documentTitle ?? citation?.title ?? label,
              onclick: () => citation && openCitation(citation),
            },
            label,
          ),
        );
      }
    }
    last = match.index + match[0].length;
  }
  nodes.push(text.slice(last));
  return nodes;
}

function renderAnswer(result) {
  const byLabel = new Map(result.citations.map((c) => [c.label, c]));
  $('#answer').replaceChildren(
    ...renderMarkdown(result.answer, byLabel),
    result.note ? el('p', { class: 'note' }, result.note) : null,
    result.insufficientContext
      ? el('p', { class: 'note' }, 'El modelo indica que el contexto es insuficiente.')
      : null,
    el(
      'p',
      { class: 'timing' },
      `Contexto: ${result.contextSize.relations} relaciones, ${result.contextSize.chunks} fragmentos, ` +
        `${result.contextSize.communities} comunidades · recuperación ${result.timings.retrievalMs} ms · ` +
        `generación ${(result.timings.generationMs / 1000).toFixed(1)} s`,
    ),
  );
  $('#citations').replaceChildren(...result.citations.map(citationItem));
}

function quote(text, source, similarity = 1) {
  const footer = el('footer', {}, source);
  if (similarity < 1) {
    footer.append(
      ' ',
      el(
        'span',
        {
          class: 'fuzzy',
          title: 'El modelo citó con pequeñas diferencias; se muestra el texto literal del documento.',
        },
        `cita aproximada · ${Math.round(similarity * 100)} %`,
      ),
    );
  }
  return el('blockquote', {}, el('div', {}, `“${text}”`), footer);
}

function citationItem(c) {
  const head = el('span', { class: 'cite' }, c.label);
  if (c.kind === 'relation') {
    return el(
      'li',
      { id: `cite-${c.label}` },
      head,
      ' ',
      el('span', { class: 'statement' }, c.statement),
      el('div', { class: 'muted' }, c.description),
      ...c.evidence.map((e) => quote(e.quote, e.documentTitle, e.similarity)),
    );
  }
  if (c.kind === 'chunk') {
    return el(
      'li',
      { id: `cite-${c.label}` },
      head,
      ' Fragmento de ',
      el('em', {}, c.documentTitle),
      quote(c.text.slice(0, 400) + (c.text.length > 400 ? '…' : ''), c.documentTitle),
    );
  }
  return el(
    'li',
    { id: `cite-${c.label}` },
    head,
    ' Comunidad: ',
    el('strong', {}, c.title),
    el('div', { class: 'muted' }, c.summary),
  );
}

function openCitation(c) {
  const item = document.getElementById(`cite-${c.label}`);
  document.querySelectorAll('.citations li.active').forEach((li) => li.classList.remove('active'));
  item?.classList.add('active');
  item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (c.kind === 'relation') {
    state.cy?.elements().removeClass('focus');
    state.cy?.getElementById(c.relationId).addClass('focus').connectedNodes().addClass('focus');
    openEvidence(c.statement, c.description, c.evidence);
  }
}

function openEvidence(title, description, evidence) {
  $('#evidence-title').textContent = title;
  $('#evidence-desc').textContent = description;
  $('#evidence-list').replaceChildren(
    ...evidence.map((e) => el('li', {}, quote(e.quote, e.documentTitle, e.similarity))),
  );
  $('#evidence').showModal();
}

// --- Grafo ----------------------------------------------------------------------------

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function renderGraph(subgraph, caption) {
  $('#graph-caption').textContent =
    `${caption} ${subgraph.nodes.length} nodos · ${subgraph.edges.length} aristas.`;
  if (!window.cytoscape) return;
  const elements = [
    ...subgraph.nodes.map((n) => ({
      data: { id: n.id, label: n.name, type: n.type, description: n.description },
    })),
    ...subgraph.edges.map((e) => ({
      data: { id: e.id, source: e.source, target: e.target, label: e.type, weight: e.weight, edge: e },
    })),
  ];
  state.cy?.destroy();
  state.cy = window.cytoscape({
    container: $('#graph'),
    elements,
    wheelSensitivity: 0.3,
    layout: { name: 'cose', animate: false, nodeRepulsion: 9000, idealEdgeLength: 110, padding: 20 },
    style: [
      {
        selector: 'node',
        style: {
          label: 'data(label)',
          'background-color': (n) => TYPE_COLORS[n.data('type')] ?? '#64748b',
          color: cssVar('--text'),
          'font-size': 10,
          'text-valign': 'bottom',
          'text-margin-y': 4,
          width: 22,
          height: 22,
        },
      },
      {
        selector: 'edge',
        style: {
          label: 'data(label)',
          'font-size': 7,
          color: cssVar('--muted'),
          width: (e) => 1 + Math.min(e.data('weight'), 5),
          'line-color': cssVar('--border'),
          'target-arrow-color': cssVar('--border'),
          'target-arrow-shape': 'triangle',
          'curve-style': 'bezier',
          'text-rotation': 'autorotate',
        },
      },
      {
        selector: '.cited',
        style: { 'line-color': cssVar('--accent'), 'target-arrow-color': cssVar('--accent') },
      },
      {
        selector: '.focus',
        style: {
          'line-color': '#f59e0b',
          'target-arrow-color': '#f59e0b',
          'border-width': 3,
          'border-color': '#f59e0b',
        },
      },
    ],
  });
  state.cy.on('tap', 'edge', (evt) => {
    const e = evt.target.data('edge');
    const name = (id) => state.cy.getElementById(id).data('label');
    openEvidence(`${name(e.source)} -[${e.type}]-> ${name(e.target)}`, e.description, e.evidence);
  });
  state.cy.on('tap', 'node', async (evt) => {
    const sub = await api(`/entities/${evt.target.id()}/neighborhood`);
    state.lastQuery = null;
    renderGraph(sub, `Vecindario de «${evt.target.data('label')}».`);
  });
}

function highlightCited(result) {
  for (const c of result.citations)
    if (c.kind === 'relation') state.cy?.getElementById(c.relationId).addClass('cited');
}

async function showSnapshot() {
  renderGraph(await api('/graph?limit=150'), 'Entidades más conectadas.');
}

// --- Arranque -------------------------------------------------------------------------

async function main() {
  state.info = await api('/info');
  $('#doc-form').addEventListener('submit', (e) => void submitDocuments(e));
  $('#url-form').addEventListener('submit', (e) => void importUrl(e));
  $('#ask-form').addEventListener('submit', (e) => void ask(e));
  $('#graph-all').addEventListener('click', () => {
    state.lastQuery = null;
    void showSnapshot();
  });
  // El nivel de comunidad solo aplica al modo global.
  const askForm = $('#ask-form');
  const syncLevel = () => {
    askForm.communityLevel.disabled = askForm.mode.value !== 'global';
  };
  askForm.addEventListener('change', syncLevel);
  syncLevel();
  void refreshCommunities().catch(() => undefined);
  $('#rebuild').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const status = $('#rebuild-status');
    button.disabled = true;
    status.textContent = 'Detectando y resumiendo comunidades…';
    try {
      const r = await api('/communities/rebuild', { method: 'POST' });
      const perLevel = (r.levels ?? []).map((n, level) => `nivel ${level}: ${n}`).join(' · ');
      status.textContent = `${r.communities} comunidades resumidas${perLevel ? ` (${perLevel})` : ''}.`;
      await Promise.all([refreshStats(), refreshCommunities()]);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $('#evidence').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close(); // clic en el fondo cierra
  });
  $('#examples').replaceChildren(
    ...EXAMPLES.map((q) =>
      el('button', { type: 'button', onclick: () => ($('#ask-form').question.value = q) }, q),
    ),
  );
  if (!window.cytoscape) await new Promise((r) => window.addEventListener('load', r, { once: true }));
  await refreshAll();
}

void main();

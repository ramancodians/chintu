/* global document */

const width = 760;
const height = 410;
const canvasLimit = 80;
const namespace = 'http://www.w3.org/2000/svg';
const shortName = (path) => path.split('/').at(-1).replace(/\.md$/i, '');
const byPath = (left, right) => left.path.localeCompare(right.path);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function vector(tag, attrs) {
  const node = document.createElementNS(namespace, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function controls() {
  const bar = element('div', undefined, 'vault-controls');
  const search = element('input');
  search.type = 'search';
  search.placeholder = 'Find a file or target';
  search.setAttribute('aria-label', 'Find a file or target');
  const check = (label) => {
    const wrapper = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.checked = true;
    wrapper.append(input, label);
    bar.append(wrapper);
    return input;
  };
  const refresh = element('button', 'Refresh');
  bar.append(search);
  const unresolved = check('Unresolved');
  const unlinked = check('Unlinked files');
  bar.append(refresh);
  return { bar, search, unresolved, unlinked, refresh };
}

function plot(nodes, edges, degree) {
  const points = new Map();
  const n = nodes.length;
  for (const [index, node] of nodes.entries()) {
    const angle = (index / Math.max(n, 1)) * 2 * Math.PI - Math.PI / 2;
    const distance = n === 1 ? 0 : n > 2 && index === 0 ? 0 : 98 + (index % 3) * 22;
    points.set(node.id, {
      x: width / 2 + Math.cos(angle) * distance * 1.65,
      y: height / 2 + Math.sin(angle) * distance,
      vx: 0,
      vy: 0,
      r: 6 + Math.min(9, Math.sqrt(degree(node.id)) * 2.1),
    });
  }
  const positions = [...points.values()];
  const pad = 36;
  const ideal = n > 18 ? 68 : 120;
  for (let step = 0; step < 56; step++) {
    for (let i = 0; i < n; i++) {
      const a = positions[i];
      for (let j = i + 1; j < n; j++) {
        const b = positions[j];
        const dx = a.x - b.x || 0.001;
        const dy = a.y - b.y;
        const distanceSquared = Math.max(64, dx * dx + dy * dy);
        const push = Math.min(2.7, (ideal * 14) / distanceSquared) / Math.sqrt(distanceSquared);
        a.vx += dx * push;
        a.vy += dy * push;
        b.vx -= dx * push;
        b.vy -= dy * push;
      }
    }
    for (const edge of edges) {
      const a = points.get(edge.source);
      const b = points.get(edge.target);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy) || 1;
      const pull = (0.018 * (length - ideal)) / length;
      a.vx += dx * pull;
      a.vy += dy * pull;
      b.vx -= dx * pull;
      b.vy -= dy * pull;
    }
    for (const point of positions) {
      point.vx = 0.69 * (point.vx + (width / 2 - point.x) * 0.0018);
      point.vy = 0.69 * (point.vy + (height / 2 - point.y) * 0.0034);
      point.x = Math.max(pad, Math.min(width - pad, point.x + point.vx));
      point.y = Math.max(pad, Math.min(height - pad, point.y + point.vy));
    }
  }
  return points;
}

function drawGraph(canvas, nodes, edges, degree, selected, choose) {
  const points = plot(nodes, edges, degree);
  const markers = new Map();
  const lines = [];
  for (const edge of edges) {
    const a = points.get(edge.source);
    const b = points.get(edge.target);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.hypot(dx, dy) || 1;
    const line = vector('line', {
      x1: a.x + (dx * a.r) / distance,
      y1: a.y + (dy * a.r) / distance,
      x2: b.x - (dx * (b.r + 3)) / distance,
      y2: b.y - (dy * (b.r + 3)) / distance,
      class: 'vault-edge',
      'marker-end': 'url(#vault-arrow)',
    });
    lines.push({ line, edge });
    canvas.append(line);
  }
  for (const node of nodes) {
    const point = points.get(node.id);
    const name = shortName(node.path);
    const marker = vector('g', {
      transform: 'translate(' + point.x + ' ' + point.y + ')',
      class: 'vault-node',
      'data-kind': node.kind,
      role: 'button',
      tabindex: '0',
      'aria-label': node.kind === 'unresolved' ? 'Unresolved target ' + node.path : node.path,
    });
    const title = vector('title', {});
    title.textContent = node.path;
    const circle = vector('circle', { r: point.r, class: 'vault-point' });
    const hit = vector('circle', { r: Math.max(14, point.r + 4), fill: 'transparent' });
    const nearRight = point.x > width * 0.77;
    const caption = vector('text', {
      x: nearRight ? -point.r - 8 : point.r + 8,
      y: 4,
      'text-anchor': nearRight ? 'end' : 'start',
      class: 'vault-caption',
    });
    if (nodes.length > 24) marker.classList.add('labels-on-focus');
    caption.textContent = name.length > 28 ? name.slice(0, 27) + '…' : name;
    marker.append(title, hit, circle, caption);
    marker.addEventListener('click', () => choose(node.id));
    marker.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose(node.id);
      }
    });
    markers.set(node.id, marker);
    canvas.append(marker);
  }
  function highlight(id) {
    for (const [nodeId, marker] of markers) {
      marker.classList.toggle('is-selected', nodeId === id);
      marker.setAttribute('aria-pressed', String(nodeId === id));
    }
    for (const { line, edge } of lines)
      line.classList.toggle('is-selected', edge.source === id || edge.target === id);
  }
  highlight(selected);
  return highlight;
}

function makeCanvas() {
  const frame = element('div', undefined, 'vault-canvas');
  const svg = vector('svg', {
    viewBox: '0 0 ' + width + ' ' + height,
    role: 'group',
    'aria-label': 'Vault link graph',
  });
  const transform = vector('g', {});
  const drawing = vector('g', {});
  const defs = vector('defs', {});
  const arrow = vector('marker', {
    id: 'vault-arrow',
    viewBox: '0 0 8 8',
    refX: 7,
    refY: 4,
    markerWidth: 5,
    markerHeight: 5,
    orient: 'auto',
  });
  arrow.append(vector('path', { d: 'M0 0 L8 4 L0 8 Z', fill: 'context-stroke' }));
  defs.append(arrow);
  transform.append(drawing);
  svg.append(defs, transform);
  const zoomBar = element('div', undefined, 'vault-zoom');
  let zoom = 1;
  let x = 0;
  let y = 0;
  let pan;
  function redraw() {
    transform.setAttribute(
      'transform',
      'translate(' +
        (x + (width * (1 - zoom)) / 2) +
        ' ' +
        (y + (height * (1 - zoom)) / 2) +
        ') scale(' +
        zoom +
        ')',
    );
  }
  function setZoom(delta) {
    zoom = Math.max(0.55, Math.min(3, zoom + delta));
    redraw();
  }
  const zoomOut = element('button', '−');
  zoomOut.setAttribute('aria-label', 'Zoom out');
  zoomOut.addEventListener('click', () => setZoom(-0.2));
  const zoomIn = element('button', '+');
  zoomIn.setAttribute('aria-label', 'Zoom in');
  zoomIn.addEventListener('click', () => setZoom(0.2));
  const reset = element('button', 'Fit');
  reset.setAttribute('aria-label', 'Fit graph');
  reset.addEventListener('click', () => {
    zoom = 1;
    x = 0;
    y = 0;
    redraw();
  });
  svg.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.vault-node') || event.button !== 0) return;
    pan = { id: event.pointerId, x: event.clientX, y: event.clientY };
    svg.setPointerCapture(event.pointerId);
    svg.classList.add('is-panning');
  });
  svg.addEventListener('pointermove', (event) => {
    if (pan?.id !== event.pointerId) return;
    const size = svg.getBoundingClientRect();
    const scale = Math.min(size.width / width, size.height / height) || 1;
    x += (event.clientX - pan.x) / scale;
    y += (event.clientY - pan.y) / scale;
    pan = { id: event.pointerId, x: event.clientX, y: event.clientY };
    redraw();
  });
  const endPan = () => {
    pan = undefined;
    svg.classList.remove('is-panning');
  };
  svg.addEventListener('pointerup', endPan);
  svg.addEventListener('pointercancel', endPan);
  svg.addEventListener('lostpointercapture', endPan);
  zoomBar.append(zoomOut, zoomIn, reset);
  frame.append(svg, zoomBar);
  return { frame, drawing };
}

function summarize(diagnostics) {
  const list = element('dl', undefined, 'vault-metrics');
  for (const [label, value] of [
    ['Vault files', diagnostics.files],
    ['Markdown scanned', diagnostics.scanned + ' / ' + diagnostics.notes],
    ['Link references', diagnostics.references],
    ['Unresolved targets', diagnostics.unresolved],
  ]) {
    const row = element('div');
    row.append(element('dt', label), element('dd', value));
    list.append(row);
  }
  return list;
}

const issueText = {
  missing: 'Target file is missing from this vault.',
  ambiguous: 'More than one vault file matches this target.',
  'outside-vault': 'This destination points outside the vault.',
  'invalid-path': 'This destination could not be decoded or normalized.',
};
const scanText = {
  scanned: 'Outgoing links scanned.',
  'partially-scanned': 'Outgoing links partially scanned.',
  'not-scanned': 'Outgoing links were outside the scan limits.',
  unreadable: 'The file could not be read.',
};

function evidence(links, getNode, selected, direction, choose) {
  const section = element('section', undefined, 'vault-evidence');
  section.append(
    element('h4', (direction === 'source' ? 'Backlinks' : 'Outgoing links') + ' · ' + links.length),
  );
  if (!links.length) section.append(element('p', 'None found in the current scan.', 'admin-muted'));
  const list = element('ul');
  for (const link of links) {
    const neighbor = getNode(link[direction]);
    const item = element('li');
    const button = element('button', neighbor.path);
    button.addEventListener('click', () => choose(neighbor.id));
    item.append(button);
    const source = direction === 'source' ? neighbor.path : selected.path;
    const references = element('ul', undefined, 'vault-reference-list');
    for (const ref of link.references) {
      references.append(element('li', source + ':' + ref.line + ' · ' + ref.syntax + ' · ' + ref.target));
    }
    if (link.count > link.references.length)
      references.append(element('li', '+' + (link.count - link.references.length) + ' more references'));
    item.append(references);
    list.append(item);
  }
  if (links.length) section.append(list);
  return section;
}

export function createVaultGraph(loadGraph, readNote, signal) {
  const root = element('section', undefined, 'vault-graph');
  const filters = controls();
  const summary = element('div');
  const results = element('div', undefined, 'vault-results');
  const graphInfo = element('p', undefined, 'admin-muted vault-view-info');
  graphInfo.setAttribute('aria-live', 'polite');
  const visual = makeCanvas();
  const nodePicker = element('select');
  nodePicker.setAttribute('aria-label', 'Inspect graph node');
  const pickerLabel = element('label', 'Inspect a node');
  pickerLabel.append(nodePicker);
  const details = element('div', undefined, 'vault-node-inspector');
  const detailsBody = element('div');
  details.append(pickerLabel, detailsBody);
  const area = element('div', undefined, 'vault-area');
  area.append(visual.frame, graphInfo, details);
  area.hidden = true;
  results.append(area);
  root.append(filters.bar, summary, results);

  let graph;
  let nodes;
  let incoming;
  let outgoing;
  let visibleIds = new Set();
  let selected;
  let updateHighlight;
  let loading;
  let noteRequest = 0;
  const degree = (id) => (incoming.get(id)?.length || 0) + (outgoing.get(id)?.length || 0);

  function inspect() {
    const node = nodes.get(selected);
    noteRequest++;
    detailsBody.replaceChildren();
    if (!node) return;
    detailsBody.append(element('h3', node.path));
    if (node.kind === 'unresolved') {
      detailsBody.append(element('p', issueText[node.issue], 'admin-muted'));
      if (node.candidates.length) {
        const candidates = element('ul', undefined, 'vault-reference-list');
        for (const path of node.candidates) candidates.append(element('li', path));
        detailsBody.append(candidates);
      }
    } else {
      const state = node.kind === 'base' ? 'Obsidian Base definition.' : scanText[node.state];
      detailsBody.append(element('p', state, 'admin-muted'));
      const view = element('button', 'Read file');
      const preview = element('div', undefined, 'vault-note-preview');
      view.addEventListener('click', async () => {
        const request = ++noteRequest;
        view.disabled = true;
        preview.replaceChildren(element('p', 'Reading file…', 'admin-muted'));
        try {
          const { note } = await readNote(node.path);
          if (request === noteRequest && !signal.aborted)
            preview.replaceChildren(element('pre', note.markdown, 'admin-content'));
        } catch (error) {
          if (request === noteRequest && !signal.aborted)
            preview.replaceChildren(element('p', error.message, 'admin-muted admin-error'));
        } finally {
          if (request === noteRequest) view.disabled = false;
        }
      });
      detailsBody.append(view, preview);
    }
    const getNode = (id) => nodes.get(id);
    detailsBody.append(
      evidence(outgoing.get(node.id) || [], getNode, node, 'target', choose),
      evidence(incoming.get(node.id) || [], getNode, node, 'source', choose),
    );
  }

  function choose(id) {
    if (!visibleIds.has(id)) {
      filters.search.value = '';
      if (nodes.get(id).kind === 'unresolved') filters.unresolved.checked = true;
      filters.unlinked.checked = true;
      selected = id;
      filter();
      return;
    }
    selected = id;
    nodePicker.value = id;
    updateHighlight(id);
    inspect();
  }

  function filter() {
    if (!graph) return;
    const search = filters.search.value.trim().toLowerCase();
    const permitted = new Set(
      graph.nodes
        .filter(
          (node) =>
            (filters.unresolved.checked || node.kind !== 'unresolved') &&
            (filters.unlinked.checked || degree(node.id) > 0),
        )
        .map((node) => node.id),
    );
    const matches = new Set(
      graph.nodes
        .filter((node) => permitted.has(node.id) && node.path.toLowerCase().includes(search))
        .map((node) => node.id),
    );
    const near = new Set(matches);
    if (search) {
      for (const { source, target } of graph.edges) {
        if (matches.has(source) && permitted.has(target)) near.add(target);
        if (matches.has(target) && permitted.has(source)) near.add(source);
      }
    }
    const visible = graph.nodes
      .filter((node) => near.has(node.id))
      .sort(
        (left, right) =>
          Number(right.id === selected) - Number(left.id === selected) ||
          Number(matches.has(right.id)) - Number(matches.has(left.id)) ||
          degree(right.id) - degree(left.id) ||
          byPath(left, right),
      )
      .slice(0, canvasLimit);
    visibleIds = new Set(visible.map((node) => node.id));
    if (!visibleIds.has(selected)) selected = visible[0]?.id;
    area.hidden = !graph.nodes.length;
    visual.drawing.replaceChildren();
    const edges = graph.edges.filter((edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target));
    updateHighlight = drawGraph(visual.drawing, visible, edges, degree, selected, choose);
    nodePicker.replaceChildren(
      ...[...visible].sort(byPath).map((node) => {
        const option = element('option', node.path);
        option.value = node.id;
        return option;
      }),
    );
    nodePicker.disabled = !visible.length;
    if (selected) nodePicker.value = selected;
    graphInfo.textContent = visible.length
      ? visible.length +
        ' nodes shown' +
        (near.size > visible.length ? ' · Narrow the search to see other files.' : '')
      : 'No nodes match these filters.';
    inspect();
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    filters.refresh.disabled = true;
    summary.replaceChildren(element('p', 'Reading vault files…', 'admin-muted'));
    try {
      graph = await loadGraph();
      if (signal.aborted) return;
      nodes = new Map(graph.nodes.map((node) => [node.id, node]));
      incoming = new Map();
      outgoing = new Map();
      for (const edge of graph.edges) {
        if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
        if (!incoming.has(edge.target)) incoming.set(edge.target, []);
        outgoing.get(edge.source).push(edge);
        incoming.get(edge.target).push(edge);
      }
      summary.replaceChildren(summarize(graph.diagnostics));
      if (graph.diagnostics.scanned < graph.diagnostics.notes) {
        const errors = graph.diagnostics.unreadable;
        const reason = errors ? ' ' + errors + ' could not be read.' : '';
        summary.append(
          element('p', 'Some Markdown files were outside the completed scan.' + reason, 'admin-muted'),
        );
      }
      if (!graph.nodes.length)
        summary.append(
          element('p', 'Add a Markdown note to this business vault to populate the graph.', 'admin-muted'),
        );
      filter();
    } catch (error) {
      if (!signal.aborted) summary.replaceChildren(element('p', error.message, 'admin-muted admin-error'));
    } finally {
      loading = false;
      filters.refresh.disabled = false;
    }
  }

  filters.search.addEventListener('input', filter);
  filters.unresolved.addEventListener('change', filter);
  filters.unlinked.addEventListener('change', filter);
  filters.refresh.addEventListener('click', () => void refresh());
  nodePicker.addEventListener('change', () => choose(nodePicker.value));
  return {
    root,
    open: () => {
      if (!graph) void refresh();
    },
  };
}

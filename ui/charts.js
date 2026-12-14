/**
 * QUEUE-19: графики без библиотек — линия по дням, круг, схема движения, полоски. Только SVG через DOM API;
 * цвета — классами из css/home.css (строгий CSP: атрибута style нет). Числа с графика всегда есть рядом списком.
 */
const SVG_NS = 'http://www.w3.org/2000/svg';

export function createSvg(documentRef) {
  return (tag, attributes = {}, parent = null) => {
    const node = documentRef.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    parent?.append(node);
    return node;
  };
}

/** Полоска: доля от 0 до 1. */
export function barOf(svg, part, className) {
  const root = svg('svg', { class: `bar ${className}`, 'aria-hidden': 'true' });
  const width = Math.min(1, Math.max(0, part)) * 100;
  svg('rect', { x: 0, y: 0, width: `${width.toFixed(2)}%`, height: '100%', rx: 3 }, root);
  return root;
}

/**
 * Круглые деления оси: шаг 1, 2, 2,5 или 5 на степень десяти, не мельче одного тенге.
 * Без нуля ось охватывает не меньше 2% величины: иначе трата в 500 ₸ при миллионном остатке выглядит обрывом.
 */
export function axisOf(values, { zero = true } = {}) {
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (zero) { low = Math.min(0, low); high = Math.max(0, high); }
  const least = Math.max(100, zero ? 0 : Math.max(Math.abs(low), Math.abs(high)) * 0.02);
  if (high - low < least) { const add = least - (high - low); high += zero ? add : add / 2; if (!zero) low -= add / 2; }
  const raw = (high - low) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(100, [1, 2, 2.5, 5, 10].map((part) => part * power).find((size) => size >= raw));
  low = Math.floor(low / step) * step;
  high = Math.ceil(high / step) * step;
  const ticks = [];
  for (let value = low; value <= high + step / 2; value += step) ticks.push(Math.round(value));
  return { low, high, ticks };
}

/** Подпись деления: «250 тыс.», «1,5 млн». */
export function axisText(minor, largest) {
  if (minor === 0) return '0';
  const write = (value) => value.toLocaleString('ru-RU', { maximumFractionDigits: 3 }).replace('-', '−');
  if (largest >= 100_000_000) return `${write(minor / 100_000_000)} млн`;
  if (largest >= 1_000_000) return `${write(minor / 100_000)} тыс.`;
  return write(minor / 100);
}

/** Какие дни подписать: в месяце — каждый пятый, дольше — начала месяцев, не больше limit подписей. */
export function dayTicks(days, limit) {
  const indexes = days.map((_, index) => index);
  if (days.length < 9 && days.length <= limit) return indexes;
  if (days.length <= 31) {
    const list = indexes.filter((index) => index === 0 || Number(days[index].slice(8)) % 5 === 0);
    return list.length > 1 && list[1] - list[0] < 3 ? list.slice(1) : list;
  }
  const starts = indexes.filter((index) => days[index].endsWith('-01'));
  const every = Math.max(1, Math.ceil(starts.length / limit));
  return starts.filter((_, index) => (starts.length - 1 - index) % every === 0);
}

/** Отрезки подряд идущих известных дней: [[0, 1, 2], [5, 6]]. */
export function knownParts(points) {
  const parts = [];
  points.forEach((point, index) => {
    if (point.minor === null) return;
    if (parts.length && parts.at(-1).at(-1) === index - 1) parts.at(-1).push(index);
    else parts.push([index]);
  });
  return parts;
}

/**
 * Линия по дням с выбором дня: мышь, касание, стрелки. Значение — строкой над графиком, чтобы палец его не закрывал.
 * points: [{ day, minor: number|null }]; null — неизвестно, линия прерывается.
 * @returns {{ node, box, draw(): void, pick(day: string): void }}  draw зовут, когда известна ширина box
 */
export function lineChart({ documentRef, make, points, label, zero = true, idle, read, dayLabel, monthLabel, onDay = () => {} }) {
  const svg = createSvg(documentRef);
  const node = make('div', 'line-chart');
  const out = make('p', 'line-read');
  out.setAttribute('aria-live', 'polite');
  const box = make('div', 'line-box');
  node.append(out, box);
  const known = points.filter((point) => point.minor !== null);
  let selected = null;
  let mark = () => {};

  function say() {
    const point = selected === null ? null : points[selected];
    out.replaceChildren(...(point ? [make('b', null, read(point)), make('span', 'muted', dayLabel(point.day))] : [make('span', 'muted', idle)]));
    onDay(point);
  }
  function pickIndex(index) {
    const next = Math.max(0, Math.min(points.length - 1, index));
    if (next === selected) return;
    selected = next;
    mark();
    say();
  }

  function draw() {
    const width = box.clientWidth;
    if (!width || !known.length) return;
    const height = 200;
    const { low, high, ticks } = axisOf(known.map((point) => point.minor), { zero });
    const largest = Math.max(Math.abs(low), Math.abs(high));
    const longest = Math.max(...ticks.map((tick) => axisText(tick, largest).length));
    const [left, right, top, bottom] = [Math.max(56, longest * 7 + 12), 12, 10, 26];
    const x = (index) => left + (points.length > 1 ? index / (points.length - 1) : 0.5) * (width - left - right);
    const y = (minor) => top + ((high - minor) / (high - low)) * (height - top - bottom);
    const hadFocus = box.contains?.(documentRef.activeElement) === true;
    const root = svg('svg', { class: 'line-svg', viewBox: `0 0 ${width} ${height}`, height, tabindex: 0, role: 'img', 'aria-label': `${label}. Стрелки влево и вправо выбирают день. Те же числа — в списке ниже.` });
    for (const tick of ticks) {
      svg('line', { x1: left, x2: width - right, y1: y(tick), y2: y(tick), class: tick === 0 ? 'axis' : 'grid-line' }, root);
      svg('text', { x: left - 8, y: y(tick) + 4, 'text-anchor': 'end' }, root).textContent = axisText(tick, largest);
    }
    const days = points.map((point) => point.day);
    const isLong = days.length > 31;
    for (const index of dayTicks(days, Math.max(2, Math.floor((width - left - right) / 44)))) {
      svg('text', { x: x(index), y: height - 6, 'text-anchor': 'middle' }, root).textContent = isLong ? monthLabel(days[index]) : String(Number(days[index].slice(8)));
    }
    for (const part of knownParts(points)) {
      const line = part.map((index, order) => `${order ? 'L' : 'M'}${x(index).toFixed(1)},${y(points[index].minor).toFixed(1)}`).join('');
      if (part.length === 1) { svg('circle', { cx: x(part[0]), cy: y(points[part[0]].minor), r: 4, class: 'line-dot' }, root); continue; }
      if (zero) svg('path', { d: `${line}L${x(part.at(-1)).toFixed(1)},${y(0)}L${x(part[0]).toFixed(1)},${y(0)}Z`, class: 'line-fill' }, root);
      svg('path', { d: line, class: 'line-path' }, root);
    }
    const cross = svg('line', { y1: top, y2: height - bottom, class: 'line-cross' }, root);
    const ring = svg('circle', { r: 5, class: 'line-dot is-ring' }, root);
    mark = () => {
      const point = selected === null ? null : points[selected];
      cross.setAttribute('visibility', point ? 'visible' : 'hidden');
      ring.setAttribute('visibility', point && point.minor !== null ? 'visible' : 'hidden');
      if (!point) return;
      for (const name of ['x1', 'x2']) cross.setAttribute(name, String(x(selected)));
      if (point.minor !== null) { ring.setAttribute('cx', String(x(selected))); ring.setAttribute('cy', String(y(point.minor))); }
    };
    const choose = (event) => {
      const rect = root.getBoundingClientRect();
      const place = ((event.clientX - rect.left) / rect.width) * width;
      pickIndex(Math.round(((place - left) / (width - left - right)) * (points.length - 1)));
    };
    root.addEventListener('pointermove', choose);
    root.addEventListener('pointerdown', choose);
    root.addEventListener('keydown', (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      pickIndex(selected === null ? (step > 0 ? 0 : points.length - 1) : selected + step);
    });
    mark();
    box.replaceChildren(root);
    if (hadFocus) root.focus();
  }
  say();
  return { node, box, draw, pick: (day) => pickIndex(points.findIndex((point) => point.day === day)) };
}

/** Круг. slices: [{ minor, tone }]; center(номер | null) -> [число, подпись]; highlight выделяет долю. */
export function donutChart({ documentRef, slices, label, center, onHover = () => {} }) {
  const svg = createSvg(documentRef);
  const root = svg('svg', { class: 'donut', viewBox: '0 0 200 200', role: 'img', 'aria-label': label });
  const pattern = svg('pattern', { id: 'pfa-hatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, svg('defs', {}, root));
  svg('rect', { width: 6, height: 6, class: 'hatch-back' }, pattern);
  svg('rect', { width: 3, height: 6, class: 'hatch-line' }, pattern);
  const whole = slices.reduce((sum, slice) => sum + slice.minor, 0);
  const radius = 78;
  const length = 2 * Math.PI * radius;
  let offset = 0;
  const arcs = slices.map((slice, index) => {
    const size = (slice.minor / whole) * length;
    const gap = slices.length > 1 ? Math.min(2, size / 2) : 0;
    const arc = svg('circle', {
      cx: 100, cy: 100, r: radius, class: `arc tone-${slice.tone}`, transform: 'rotate(-90 100 100)',
      'stroke-dasharray': `${(size - gap).toFixed(2)} ${(length - size + gap).toFixed(2)}`, 'stroke-dashoffset': (-offset).toFixed(2),
    }, root);
    offset += size;
    arc.addEventListener('pointerenter', () => onHover(index));
    arc.addEventListener('pointerdown', () => onHover(index));
    arc.addEventListener('pointerleave', (event) => { if (event.pointerType === 'mouse') onHover(null); });
    return arc;
  });
  const value = svg('text', { x: 100, y: 97, 'text-anchor': 'middle', class: 'donut-value' }, root);
  const name = svg('text', { x: 100, y: 117, 'text-anchor': 'middle', class: 'donut-label' }, root);
  function highlight(index) {
    arcs.forEach((arc, place) => arc.setAttribute('class', `arc tone-${slices[place].tone}${index !== null && place !== index ? ' is-dim' : ''}`));
    [value.textContent, name.textContent] = center(index);
  }
  highlight(null);
  return { node: root, highlight };
}

/** Раскладка схемы движения: столбцы узлов и ленты между ними, толщина — сумма. */
export function layoutFlow(flow, { width, height, nodeWidth, gap, right }) {
  const nodes = flow.nodes.map((node) => ({ ...node, incoming: [], outgoing: [] }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links = flow.links.filter((link) => byId.has(link.from) && byId.has(link.to)).map((link) => ({ ...link, source: byId.get(link.from), target: byId.get(link.to) }));
  for (const link of links) { link.source.outgoing.push(link); link.target.incoming.push(link); }
  const sum = (list) => list.reduce((total, entry) => total + entry.minor, 0);
  for (const node of nodes) node.minor = Math.max(sum(node.incoming), sum(node.outgoing));
  const columns = [...new Set(nodes.map((node) => node.column))].sort((a, b) => a - b).map((column) => nodes.filter((node) => node.column === column));
  const scale = Math.min(...columns.map((column) => (height - (column.length - 1) * gap) / sum(column)));
  const step = (width - right - nodeWidth) / Math.max(1, columns.length - 1);
  columns.forEach((column, index) => {
    let y = (height - (sum(column) * scale + (column.length - 1) * gap)) / 2;
    for (const node of column) {
      Object.assign(node, { x: index * step, y, height: node.minor * scale });
      y += node.height + gap;
    }
  });
  for (const link of links) link.width = link.minor * scale;
  for (const column of columns) {
    if (column.length === 1 && column[0].incoming.length === 1) column[0].y = column[0].incoming[0].startY;
    for (const node of column) {
      let y = node.y;
      for (const link of node.outgoing.sort((a, b) => a.target.y - b.target.y)) { link.startY = y; y += link.width; }
    }
  }
  for (const node of nodes) {
    let y = node.y;
    for (const link of node.incoming.sort((a, b) => a.source.y - b.source.y)) { link.endY = y; y += link.width; }
  }
  return { nodes, links };
}

/** Схема движения. onHover({ title, minor } | null) — что под указателем. На узком экране без столбца источников. */
export function flowChart({ documentRef, flow, width, label, text, onHover = () => {} }) {
  const svg = createSvg(documentRef);
  const isNarrow = width < 520;
  const height = isNarrow ? 350 : 380;
  const pad = 14;
  const nodeWidth = 10;
  const shown = isNarrow ? { ...flow, nodes: flow.nodes.filter((node) => node.column > 0) } : flow;
  const { nodes, links } = layoutFlow(shown, { width, height, nodeWidth, gap: 30, right: isNarrow ? 118 : 150 });
  const root = svg('svg', { class: 'flow-svg', viewBox: `0 ${-pad} ${width} ${height + pad * 2}`, height: height + pad * 2, role: 'img', 'aria-label': label });
  const listen = (node, info, related) => {
    const on = () => { for (const { path, base } of related()) path.setAttribute('class', `${base} is-on`); onHover(info); };
    node.addEventListener('pointerenter', on);
    node.addEventListener('pointerdown', on);
    node.addEventListener('pointerleave', () => { for (const { path, base } of related()) path.setAttribute('class', base); onHover(null); });
  };
  const ribbons = links.map((link) => {
    const [x1, x2] = [link.source.x + nodeWidth, link.target.x];
    const middle = (x1 + x2) / 2;
    const [y1, y2] = [link.startY + link.width / 2, link.endY + link.width / 2];
    const base = `flow-link tone-${link.target.tone}`;
    const path = svg('path', { class: base, d: `M${x1},${y1}C${middle},${y1} ${middle},${y2} ${x2},${y2}`, 'stroke-width': Math.max(1, link.width - 2) }, root);
    const ribbon = { path, base, link };
    listen(path, { title: `${link.source.label} → ${link.target.label}`, minor: link.minor }, () => [ribbon]);
    return ribbon;
  });
  const room = isNarrow ? 15 : 20;
  for (const node of nodes) {
    const rect = svg('rect', { x: node.x, y: node.y, width: nodeWidth, height: Math.max(2, node.height), rx: 2, class: `flow-node tone-${node.tone}` }, root);
    listen(rect, { title: node.label, minor: node.minor }, () => ribbons.filter(({ link }) => link.source === node || link.target === node));
    const x = node.x + nodeWidth + 7;
    const title = svg('text', { x, y: node.y + node.height / 2 - 3 }, root);
    svg('tspan', { x }, title).textContent = node.label.length > room ? `${node.label.slice(0, room - 1)}…` : node.label;
    svg('tspan', { x, dy: '1.25em', class: 'flow-value' }, title).textContent = text(node.minor);
  }
  return root;
}

/** Перерисовка при изменении ширины узла; clear() — перед новым рендером. Без ResizeObserver рисует один раз. */
export function createWidthWatch(windowRef) {
  const entries = new Map(); // узел -> { draw, width }
  const Observer = windowRef?.ResizeObserver;
  const observer = Observer ? new Observer((changes) => {
    for (const { target } of changes) {
      const entry = entries.get(target);
      const width = target.clientWidth;
      if (!entry || !width || entry.width === width) continue;
      entry.width = width;
      entry.draw();
    }
  }) : null;
  return {
    watch(node, draw) { entries.set(node, { draw, width: 0 }); if (observer) observer.observe(node); else draw(); },
    clear() { observer?.disconnect(); entries.clear(); },
  };
}

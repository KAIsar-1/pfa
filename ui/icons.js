// Иконки из макета пары А (stroke 2, viewBox 24x24). Создаются через DOM API, без разметки в строках.
const SVG_NS = 'http://www.w3.org/2000/svg';

const SHAPES = {
  user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7' }]],
  clock: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3 2' }]],
  refresh: [['path', { d: 'M20 12a8 8 0 11-2.3-5.7M20 4v4h-4' }]],
  table: [['rect', { x: 4, y: 3, width: 16, height: 18, rx: 2 }], ['path', { d: 'M4 9h16M4 15h16M10 3v18' }]],
  denied: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M5.6 5.6l12.8 12.8' }]],
  window: [['rect', { x: 3, y: 5, width: 18, height: 14, rx: 2 }], ['path', { d: 'M3 9h18M9.5 12.5l5 4M14.5 12.5l-5 4' }]],
  lock: [['rect', { x: 5, y: 11, width: 14, height: 9, rx: 2 }], ['path', { d: 'M8 11V8a4 4 0 018 0v3' }]],
  server: [['rect', { x: 4, y: 4, width: 16, height: 6, rx: 1.5 }], ['rect', { x: 4, y: 14, width: 16, height: 6, rx: 1.5 }], ['path', { d: 'M8 7h.01M8 17h.01' }]],
  wifiOff: [['path', { d: 'M2 9a15 15 0 0120 0M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0M4 4l16 16' }]],
  exit: [['path', { d: 'M9 4H5v16h4M16 8l4 4-4 4M20 12H9' }]],
  check: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M8 12.5l3 3 5-6' }]],
  import: [['path', { d: 'M6 3h8l4 4v14H6zM14 3v4h4M12 17v-6M9.5 13l2.5-2.5 2.5 2.5' }]],
  home: [['path', { d: 'M4 11l8-7 8 7M6 9.5V20h12V9.5M10 20v-5h4v5' }]],
  banks: [['path', { d: 'M3 10l9-6 9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18' }]],
  operations: [['path', { d: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01' }]],
  close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  tag: [['path', { d: 'M3 12V4h8l10 10-8 8z' }], ['circle', { cx: 7.5, cy: 8.5, r: 1.2 }]],
  note: [['path', { d: 'M5 4h14v12l-4 4H5zM15 20v-4h4M8 9h8M8 13h5' }]],
  ban: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M5.6 5.6l12.8 12.8' }]],
  review: [['path', { d: 'M9 5H5v16h14V5h-4M9 3h6v4H9z' }], ['path', { d: 'M8.5 14l2.5 2.5 4.5-5' }]],
  swap: [['path', { d: 'M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  settings: [['circle', { cx: 12, cy: 12, r: 3 }], ['path', { d: 'M10.3 5L10.4 2.1L13.6 2.1L13.7 5L15.7 5.8L17.9 3.9L20.1 6.1L18.2 8.3L19 10.3L21.9 10.4L21.9 13.6L19 13.7L18.2 15.7L20.1 17.9L17.9 20.1L15.7 18.2L13.7 19L13.6 21.9L10.4 21.9L10.3 19L8.3 18.2L6.1 20.1L3.9 17.9L5.8 15.7L5 13.7L2.1 13.6L2.1 10.4L5 10.3L5.8 8.3L3.9 6.1L6.1 3.9L8.3 5.8z' }]],
  budget: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 3v9l6.4 6.4' }]],
  analytics: [['path', { d: 'M5 20v-9M12 20V4M19 20v-6' }]],
};

export const ICON_NAMES = Object.freeze(Object.keys(SHAPES));

/** SVG-иконка по имени; неизвестное имя — ошибка (опечатку видно сразу). */
export function createIcon(documentRef, name, className = 'ico') {
  const shapes = SHAPES[name];
  if (!shapes) throw new RangeError(`Неизвестная иконка: ${name}`);
  const create = typeof documentRef.createElementNS === 'function'
    ? (tag) => documentRef.createElementNS(SVG_NS, tag)
    : (tag) => documentRef.createElement(tag);
  const svg = create('svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of shapes) {
    const node = create(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    svg.append(node);
  }
  return svg;
}

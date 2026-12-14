// Минимальный DOM для тестов экранов: ровно то, чем пользуются ui/login-page.js и ui/app.js.
export class FakeEl {
  constructor(tag) {
    this.tagName = tag;
    this.className = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.dataset = {};
    this.attrs = {};
    this.children = [];
    this.parent = null;
    this.listeners = {};
  }
  setAttribute(name, value) { this.attrs[name] = value; if (name === 'class') this.className = value; }
  getAttribute(name) { return this.attrs[name] ?? null; }
  removeAttribute(name) { delete this.attrs[name]; }
  append(...nodes) {
    for (const item of nodes) {
      const node = typeof item === 'string' ? Object.assign(new FakeEl('#text'), { textContent: item }) : item; // как DOM: строка -> текстовый узел
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { for (const c of this.children) c.parent = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; } }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { if (!this.disabled) for (const fn of this.listeners.click ?? []) fn(); }
  /** Первый потомок (в глубину), для которого predicate истинен. */
  find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const deeper = child.find(predicate);
      if (deeper) return deeper;
    }
    return null;
  }
}
export const fakeDocument = () => ({ createElement: (tag) => new FakeEl(tag), createElementNS: (ns, tag) => new FakeEl(tag) });
/** Все тексты узла и потомков одной строкой. */
export const textOf = (node) => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');
export const hasClass = (node, name) => String(node.className).split(/\s+/).includes(name);
export const tick = () => new Promise((resolve) => setImmediate(resolve));

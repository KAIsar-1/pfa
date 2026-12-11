// Проверка всех import проекта: путь должен резолвиться в существующий файл.
// Тест падает, если в js/, parsers/, tests/, корневых .js/.mjs или в <script src> страниц
// есть импорт, который не находится на диске (опечатка, переименованный файл,
// другой регистр букв), либо пакет не объявлен в package.json.
// Дополнительно: ядро (js/) не импортирует из parsers/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_DIRS = ['js', 'parsers', 'ui', 'tests'];
const SELF = fileURLToPath(import.meta.url); // содержит образцы import в строках для самопроверки сканера
const SKIP_DIRS = new Set(['node_modules', '.git', 'fixtures']);

// Папки: js/ — ядро, parsers/ — банковские адаптеры, ui/ — экраны. Ядро не знает о парсерах.
const toPosix = (p) => p.split(path.sep).join('/'); // одинаковые пути на Windows и Linux/macOS

// ---------- разбор исходников ----------

// Лексический проход: комментарии убираются, содержимое строк, шаблонов и regex-литералов заменяется
// метками. Так слова import/export/require внутри строк ('import', '#import', 'nav-import') и regex
// не принимаются за ключевые слова, а кавычки внутри regex не сбивают разбор.
const MARK = '\u0001';
const REGEX_AFTER_KEYWORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'instanceof', 'yield', 'await']);
const REGEX_AFTER_CHAR = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const isWordChar = (c) => /[\w$]/.test(c);

/** Индекс сразу после шаблонной строки, которая начинается с ` в позиции start. */
function skipTemplate(src, start) {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '`') return i + 1;
    if (src[i] === '$' && src[i + 1] === '{') { i = skipTemplateExpression(src, i + 2); continue; }
    i += 1;
  }
  return src.length;
}

/** Индекс сразу после } , закрывающей ${ ... } (внутри бывают строки, вложенные шаблоны и скобки). */
function skipTemplateExpression(src, start) {
  let depth = 1;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') {
      i += 1;
      while (i < src.length && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
      i += 1;
      continue;
    }
    if (c === '`') { i = skipTemplate(src, i); continue; }
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return i + 1; }
    i += 1;
  }
  return src.length;
}

/** Код без комментариев; каждая строка/шаблон заменена меткой "\u0001N\u0001", каждый regex — `_re_`. */
export function maskSource(source) {
  const literals = []; // { value, template }
  let code = '';
  let i = 0;
  let prev = '';   // последний значимый символ кода ('"' — после строки, ')' — после regex)
  let word = '';   // слово, которым заканчивается код, если prev — буква/цифра
  let gap = false; // между prev и текущим символом были пробелы
  const n = source.length;
  const push = (value, template) => {
    literals.push({ value, template });
    code += `"${MARK}${literals.length - 1}${MARK}"`;
    prev = '"';
    word = '';
    gap = false;
  };
  while (i < n) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') { while (i < n && source[i] !== '\n') i += 1; continue; }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      code += ' ';
      gap = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let value = '';
      while (j < n && source[j] !== ch && source[j] !== '\n') {
        if (source[j] === '\\') { value += source.slice(j, j + 2); j += 2; } else { value += source[j]; j += 1; }
      }
      push(value, false);
      i = j + 1;
      continue;
    }
    if (ch === '`') {
      const end = skipTemplate(source, i);
      push(source.slice(i + 1, end - 1), true);
      i = end;
      continue;
    }
    const regexAllowed = prev === '' || (isWordChar(prev) ? REGEX_AFTER_KEYWORD.has(word) : REGEX_AFTER_CHAR.has(prev));
    if (ch === '/' && regexAllowed) {
      let j = i + 1;
      let inClass = false;
      while (j < n && source[j] !== '\n') {
        const c = source[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        j += 1;
      }
      if (source[j] === '/') {
        j += 1;
        while (j < n && /[a-z]/i.test(source[j])) j += 1;
        code += ' _re_ ';
        prev = ')';
        word = '';
        gap = false;
        i = j;
        continue;
      }
    }
    code += ch;
    i += 1;
    if (/\s/.test(ch)) { gap = true; continue; }
    word = isWordChar(ch) ? (!gap && isWordChar(prev) ? word + ch : ch) : '';
    prev = ch;
    gap = false;
  }
  return { code, literals };
}

/** Все литеральные спецификаторы: import/export ... from, import 'x', import('x'), require('x'). */
export function extractSpecifiers(source) {
  const { code, literals } = maskSource(source);
  const STR = `"${MARK}(\\d+)${MARK}"`;
  const found = [];
  const patterns = [
    new RegExp(String.raw`\bimport(?![\w$])\s*(?:[\w$]+\s*(?:,\s*)?)?(?:\*\s*as\s+[\w$]+\s*|\{[^}]*\}\s*)?(?:from\s*)?${STR}`, 'g'),
    new RegExp(String.raw`\bexport(?![\w$])\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*${STR}`, 'g'),
    new RegExp(String.raw`\bimport(?![\w$])\s*\(\s*${STR}\s*\)`, 'g'),
    new RegExp(String.raw`\brequire(?![\w$])\s*\(\s*${STR}\s*\)`, 'g'),
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const literal = literals[Number(m[1])];
      if (!literal.template) found.push(literal.value); // шаблонные строки, как и раньше, не проверяются
    }
  }
  return [...new Set(found)];
}

/** Локальные <script src> / <script type=module src> из HTML. */
export function extractHtmlScripts(html) {
  return [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
}

// ---------- резолв ----------

/** Файл существует с точным регистром имени (на macOS/Windows fs этого не гарантирует). */
function existsExactCase(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  return fs.readdirSync(path.dirname(file)).includes(path.basename(file));
}

function packageName(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** @returns {string|null} текст проблемы или null, если путь резолвится */
export function checkSpecifier(spec, fromFile, { root = ROOT, dependencies = new Set() } = {}) {
  if (/^https?:\/\//.test(spec) || spec.startsWith('data:')) return null; // внешний URL — вне проверки
  if (spec.startsWith('node:')) {
    return isBuiltin(spec) ? null : `неизвестный встроенный модуль ${spec}`;
  }
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const clean = spec.split(/[?#]/)[0];
    const target = clean.startsWith('/') ? path.join(root, clean) : path.resolve(path.dirname(fromFile), clean);
    return existsExactCase(target) ? null : `файл не найден: ${toPosix(path.relative(root, target))}`;
  }
  if (isBuiltin(spec)) return null;
  return dependencies.has(packageName(spec)) ? null : `пакет ${packageName(spec)} не объявлен в package.json`;
}

// ---------- обход проекта ----------

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function projectFiles(root = ROOT) {
  const code = CODE_DIRS.flatMap((d) => walk(path.join(root, d), ['.js', '.mjs']));
  const rootEntries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isFile());
  const rootCode = rootEntries.filter((e) => ['.js', '.mjs'].includes(path.extname(e.name))).map((e) => path.join(root, e.name));
  const html = rootEntries.filter((e) => e.name.endsWith('.html')).map((e) => path.join(root, e.name));
  return { code: [...code, ...rootCode], html: [...html, ...walk(path.join(root, 'ui'), ['.html'])] };
}

function readDependencies(root = ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
}

/** Все проблемы с импортами в проекте: [{ file, spec, problem }] */
export function findBrokenImports(root = ROOT) {
  const dependencies = readDependencies(root);
  const { code, html } = projectFiles(root);
  const broken = [];
  for (const file of code) {
    if (file === SELF) continue;
    for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
      const problem = checkSpecifier(spec, file, { root, dependencies });
      if (problem) broken.push({ file: toPosix(path.relative(root, file)), spec, problem });
    }
  }
  for (const file of html) {
    for (const spec of extractHtmlScripts(fs.readFileSync(file, 'utf8'))) {
      const problem = checkSpecifier(spec, file, { root, dependencies });
      if (problem) broken.push({ file: toPosix(path.relative(root, file)), spec, problem });
    }
  }
  return broken;
}

// ---------- тесты ----------

test('все import проекта резолвятся в существующие файлы или объявленные пакеты', () => {
  const { code, html } = projectFiles();
  assert.ok(code.length > 10, 'тест нашёл подозрительно мало файлов: проверьте пути');
  assert.ok(html.length >= 1, 'не найден ни один html');
  const broken = findBrokenImports();
  assert.deepEqual(broken, [], `Не резолвятся импорты:\n${broken.map((b) => `  ${b.file}: "${b.spec}" — ${b.problem}`).join('\n')}`);
});

test('ядро js/ не импортирует из parsers/ (без исключений)', () => {
  const parsersDir = path.join(ROOT, 'parsers') + path.sep;
  const violations = [];
  for (const file of walk(path.join(ROOT, 'js'), ['.js', '.mjs'])) {
    for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      if (path.resolve(path.dirname(file), spec).startsWith(parsersDir)) {
        violations.push(`${toPosix(path.relative(ROOT, file))} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Ядро импортирует из parsers/:\n  ${violations.join('\n  ')}`);
});

// ---------- проверка самого сканера ----------

test('сканер находит все виды import и не реагирует на комментарии и строки', () => {
  const src = `
    import a from './a.js';
    import { b, c } from "./b.js";
    import * as d from './d.js';
    import e, { f } from './e.js';
    import './side-effect.js';
    import {
      multi,
      line
    } from './multi.js';
    export { g } from './g.js';
    export * from './h.js';
    const lazy = await import('./lazy.js');
    const cjs = require('./cjs.js');
    const url = 'https://example.com/x.js'; // import './in-comment.js';
    /* import './in-block-comment.js'; */
    const text = 'импорт не из этого мира';
    const meta = import.meta.url;
    const dynamicVar = await import(someVariable);
  `;
  assert.deepEqual(extractSpecifiers(src).sort(), [
    './a.js', './b.js', './cjs.js', './d.js', './e.js', './g.js', './h.js', './lazy.js', './multi.js', './side-effect.js',
  ]);
});

test('слово import внутри строк, шаблонов и regex не принимается за импорт', () => {
  const src = [
    "icon('import', 'ico nav-ico');",
    "link.setAttribute('href', '#import');",
    "link.setAttribute('aria-current', 'page'); const cls = 'nav-import';",
    "const hit = byClass(root, 'nav-import').attrs['aria-current'];",
    'const dq = "import";',
    "const sample = \"import x from './in-string.js'\";",
    "const code = 'export * from \"./in-string-2.js\"; require(\"./in-string-3.js\")';",
    'const tpl = `import "./in-template.js" ${name}`;',
    "const re = /import\\s*['\"]([^'\"]+)['\"]/g;",
    "const quote = /'/.test(text);",
    "import real from './after-regex.js';",
  ].join('\n');
  assert.deepEqual(extractSpecifiers(src), ['./after-regex.js']);
});

test('настоящие import, export from, import() и require рядом со строками-двойниками по-прежнему находятся', () => {
  const src = [
    "icon('import', 'ico');",
    "import a from './a.js'; icon('import', 'x');",
    "export { b } from './b.js'; const s = 'import';",
    "export * as c from './c.js';",
    "const lazy = await import('./lazy.js'); log('import', 1);",
    "const cjs = require('./cjs.js'); log('require', 2);",
    "import './side.js';",
    "const t = `${cond ? `nested` : 'import'}`; import d from './d.js';",
  ].join('\n');
  assert.deepEqual(extractSpecifiers(src).sort(), ['./a.js', './b.js', './c.js', './cjs.js', './d.js', './lazy.js', './side.js']);
});

test('битые import находятся и среди строк со словом import; ложных срабатываний нет', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imports-'));
  try {
    for (const dir of ['js', 'ui', 'tests', 'parsers']) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: {} }));
    fs.writeFileSync(path.join(root, 'js', 'real.js'), 'export const x = 1;');
    // как ui/app.js владельца: 'import' в строках и обращение к свойству после строки
    fs.writeFileSync(path.join(root, 'ui', 'screen.js'), [
      "import { x } from '../js/real.js';",
      "icon('import', 'ico nav-ico');",
      "link.setAttribute('href', '#import');",
      "link.setAttribute('aria-current', 'page');",
      "const value = find('nav-import').attrs['aria-current'];",
    ].join('\n'));
    // настоящие ошибки на фоне тех же строк
    fs.writeFileSync(path.join(root, 'ui', 'broken.js'), [
      "icon('import', 'ico');",
      "import './missing.js';",
      "export * from './gone.js';",
      "const lazy = await import('./nowhere.js');",
      "const old = require('ghost-package');",
      "link.setAttribute('href', '#import');",
    ].join('\n'));
    const broken = findBrokenImports(root).map((b) => `${b.file}|${b.spec}`).sort();
    assert.deepEqual(broken, ['ui/broken.js|./gone.js', 'ui/broken.js|./missing.js', 'ui/broken.js|./nowhere.js', 'ui/broken.js|ghost-package']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('сканер html берёт только <script src>', () => {
  const html = `<script src="https://cdn/x.js"></script>
    <script type="module" src="./js/app.js"></script><script>const x = 1;</script><link href="a.css">`;
  assert.deepEqual(extractHtmlScripts(html), ['https://cdn/x.js', './js/app.js']);
});

test('битые импорты действительно обнаруживаются (отсутствующий файл, регистр, пакет)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imports-'));
  try {
    fs.mkdirSync(path.join(root, 'js'));
    fs.mkdirSync(path.join(root, 'tests'));
    fs.mkdirSync(path.join(root, 'parsers'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { known: '1' } }));
    fs.writeFileSync(path.join(root, 'js', 'real.js'), 'export const x = 1;');
    fs.writeFileSync(path.join(root, 'js', 'main.js'), [
      "import { x } from './real.js';",
      "import './missing.js';",
      "import './Real.js';",
      "import known from 'known';",
      "import ghost from 'ghost-package';",
      "import fs from 'node:fs';",
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'index.html'), '<script type="module" src="./js/nope.js"></script>');
    const broken = findBrokenImports(root).map((b) => `${b.file}|${b.spec}`).sort();
    assert.deepEqual(broken, ['index.html|./js/nope.js', 'js/main.js|./Real.js', 'js/main.js|./missing.js', 'js/main.js|ghost-package']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

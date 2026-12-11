#!/usr/bin/env node
// scripts/check-leaks.mjs
// Ищет значения из Golden Dataset (JSON вне репозитория) в рабочем дереве и во всей
// истории git-репозитория. Node.js 20+, без внешних зависимостей, без сети.
//
// Запуск:
//   node scripts/check-leaks.mjs --golden <путь к JSON вне репозитория> --repo <путь к репозиторию>
//   (необязательно) --max-print N    сколько находок печатать (по умолчанию 1000)
//   (необязательно) --no-name-parts  не искать отдельные слова из составных имён
//
// Код возврата: 0 - находок нет, 1 - есть находки или есть бинарные файлы, не проверенные
// по содержимому, 2 - ошибка запуска.
//
// Сканер только читает: он ничего не меняет и не заменяет ни в репозитории, ни в Golden Dataset.
//
// Особые случаи:
//   - даты ГГГГ-ММ-ДД из Golden не считаются идентификаторами (пропуск считается);
//   - служебные фразы банка (COMMON_WORDS) не считаются именами ни целиком, ни по словам;
//   - сумма 123.40 ищется ещё как 123.4 и 12340 (целая часть от трёх цифр);
//   - категория «реквизит» ищется всегда и не зависит от Golden: счёт KZ из 20 знаков и
//     «Справка №<цифры>». Выдуманные значения (нули, TEST, FAKE) пропускаются.
//
// Безопасность вывода: скрипт печатает только категорию, короткий хеш коммита или
// WORKTREE, путь (с замаскированными совпадениями) и номер строки либо пометку
// [сообщение] / [автор] / [имя файла], плюс счётчики. Значения из Golden Dataset,
// найденные строки и тексты системных ошибок не печатаются.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

// ---------------------------------------------------------------------------
// Ошибки: печатается только наше собственное безопасное сообщение.
// ---------------------------------------------------------------------------
class SafeError extends Error {}

const NAME = 'имя';
const AMOUNT = 'сумма';
const ID = 'идентификатор';
const HASH = 'хеш';
const REQ = 'реквизит'; // встроенные шаблоны: счёт KZ и «Справка №», ищутся по форме, а не по Golden
const GOLDEN_CATS = [NAME, AMOUNT, ID, HASH];
const CATS = [...GOLDEN_CATS, REQ];

// Группы шаблонов. Категория в выводе одна (cat), способ поиска разный:
//   regex  - пробелы внутри имени = любое число пробельных символов (поиск в Node);
//   verify - git grep ищет самое длинное слово имени, а полное имя проверяется в Node по строке;
//   word   - git grep -w (границы слов).
const GROUPS = [
  { key: 'name', cat: NAME, regex: false, word: false },
  { key: 'namerx', cat: NAME, regex: true, verify: true, word: false },
  { key: 'nameword', cat: NAME, regex: false, word: true },
  { key: 'amount', cat: AMOUNT, regex: false, word: true },
  { key: 'id', cat: ID, regex: false, word: true },
  { key: 'hash', cat: HASH, regex: false, word: true },
];

const MAX_DECODE = 64 * 1024 * 1024; // файлы UTF-16 крупнее этого не декодируются

// Общие слова: целиком совпавшее значение пропускается (регистр и пробелы не важны).
const COMMON_WORDS = [
  'Покупка', 'Покупки', 'Перевод', 'Переводы', 'Пополнение', 'Пополнения',
  'Перевод на свой', 'Перевод на свою карту', 'Перевод между своими счетами',
  // Служебные фразы банка: не имена ни целиком, ни по словам (слова попадают в COMMON_PARTS).
  'С карты другого банка', 'Аппарат самообслуживания', 'Билет Avtobys. Оплата проезда',
  'Оплата Kaspi Red счет', 'Оплата Kaspi Кредита счет',
  'Снятие', 'Снятие наличных', 'Платёж', 'Платеж', 'Оплата', 'Возврат',
  'Комиссия', 'Кэшбэк', 'Кешбэк', 'Доход', 'Доходы', 'Расход', 'Расходы',
  'Без категории', 'Прочее', 'Другое', 'Выписка', 'Заблокировано',
  'Kaspi Gold', 'Kaspi Red', 'Kaspi Pay', 'Kaspi Bank', 'Kaspi.kz', 'Kaspi Депозит',
  'KZT', 'USD', 'EUR', 'RUB', 'Тенге',
  'Debit', 'Credit', 'Expense', 'Income', 'Transfer', 'Refund', 'Purchase',
  'Payment', 'Deposit', 'Withdrawal', 'Fee', 'Cashback', 'Uncategorized',
  'Other', 'Pending', 'Completed', 'Booked', 'Success', 'Cash', 'Card', 'Account',
  // Слова из метаданных датасета (служебные значения, а не данные выписки).
  'Golden', 'Dataset', 'Golden Dataset', 'Source', 'Statement', 'Operation', 'Operations',
  'Category', 'Categories', 'Metadata', 'Schema', 'Version', 'Generated', 'Description',
  'Currency', 'Balance', 'Transaction', 'Transactions', 'Counterparty', 'Merchant',
  'Датасет', 'Эталон', 'Источник', 'Операция', 'Операции', 'Категория', 'Категории',
  'Описание', 'Контрагент', 'Валюта', 'Остаток',
];

// Круглая сумма: целое вида d×10^k, k>=3 (1000, 5000, 10000, 100000, 1000000), в том числе «1000.00».
// Такие числа есть в любой выписке, поиск по ним даёт лавину ложных срабатываний.
const isRoundAmount = (I, F) => F.replace(/0+$/, '') === '' && /^[1-9]0{3,}$/.test(I);

const norm = (s) => s.normalize('NFC').replace(/\s+/gu, ' ').trim();
// Для сравнения с общими словами «ё» и «е» не различаются («счёт» = «счет»).
const foldYo = (s) => s.replace(/ё/gu, 'е');
const COMMON = new Set(COMMON_WORDS.map((w) => foldYo(norm(w).toLowerCase())));
// Слова, входящие в общие фразы («kaspi» из «Kaspi Gold»), в поиск по частям имён не попадают.
const COMMON_PARTS = new Set([...COMMON].flatMap((w) => w.split(/[^\p{L}]+/u)).filter(Boolean));

// Дата ГГГГ-ММ-ДД (месяц 01-12, день 01-31): значение из Golden не считается идентификатором.
const ISO_DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;

const HELP = `Использование:
  node scripts/check-leaks.mjs --golden <JSON вне репозитория> --repo <репозиторий> [--max-print N] [--no-name-parts]

Коды возврата: 0 - находок нет, 1 - есть находки (или есть бинарные файлы, не проверенные
по содержимому), 2 - ошибка запуска.
--no-name-parts отключает поиск отдельных слов из составных имён (меньше ложных срабатываний).
Категория «реквизит» (счёт KZ из 20 знаков, «Справка №<цифры>») ищется всегда, без Golden;
выдуманные значения (нули, TEST, FAKE) пропускаются. Сканер только читает.`;

// ---------------------------------------------------------------------------
// Аргументы
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { golden: null, repo: null, maxPrint: 1000, nameParts: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--golden') out.golden = argv[++i];
    else if (a === '--repo') out.repo = argv[++i];
    else if (a === '--max-print') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new SafeError('Некорректное значение --max-print.');
      out.maxPrint = n;
    } else if (a === '--no-name-parts') out.nameParts = false;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new SafeError('Неизвестный аргумент. Смотрите --help.');
  }
  return out;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------
function baseEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function gitSync(args, { cwd, env, input } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (r.error) {
    if (r.error.code === 'ENOENT') throw new SafeError('git не найден в PATH.');
    throw new SafeError('Не удалось запустить git.');
  }
  return r;
}

// Проверка: умеет ли git grep -i сворачивать регистр кириллицы в какой-нибудь локали.
function probeUnicodeFold(dir, env) {
  const file = path.join(dir, 'probe.txt');
  fs.writeFileSync(file, 'Ж\n', { mode: 0o600 });
  const candidates = [
    env,
    { ...env, LC_ALL: 'C.UTF-8' },
    { ...env, LC_ALL: 'en_US.UTF-8' },
    { ...env, LC_ALL: 'ru_RU.UTF-8' },
  ];
  for (const e of candidates) {
    const r = spawnSync('git', ['grep', '--no-index', '-F', '-i', '-q', '-e', 'ж', '--', 'probe.txt'], {
      cwd: dir,
      env: e,
      stdio: 'ignore',
    });
    if (r.error && r.error.code === 'ENOENT') throw new SafeError('git не найден в PATH.');
    if (r.status === 0) return { ok: true, env: e };
  }
  return { ok: false, env };
}

// Запуск git grep; stdout разбирается потоково, тексты совпадений не сохраняются.
function runGrep({ top, env, patFile, fixed, word, revs, lines: wholeLines = false, onRecord }) {
  const args = [
    '-C', top, '-c', 'core.quotepath=false',
    'grep', '-I', fixed ? '-F' : '-E', '-i', ...(word ? ['-w'] : []),
    ...(wholeLines ? [] : ['-o']), '-n', '-z', '--no-color', '-f', patFile,
    ...(revs || []), '--', '.', ':(exclude,glob)**/node_modules/**',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const parts = line.split('\0');
        if (parts.length < 2) continue;
        let where = 'WORKTREE';
        let p = parts[0];
        let commit = null;
        if (revs) {
          const i = p.indexOf(':');
          if (i < 0) continue;
          commit = p.slice(0, i);
          where = commit.slice(0, 8);
          p = p.slice(i + 1);
        }
        const lineNo = Number(parts[1]);
        if (!Number.isInteger(lineNo)) continue;
        onRecord({ where, commit, path: p, line: lineNo, text: wholeLines ? parts.slice(2).join('\0') : '' });
      }
    });
    child.on('error', (e) => {
      reject(new SafeError(e && e.code === 'ENOENT' ? 'git не найден в PATH.' : 'Не удалось запустить git grep.'));
    });
    child.on('close', (code) => {
      if (code === 0 || code === 1) resolve();
      else reject(new SafeError(`git grep завершился с ошибкой (код ${code}).`));
    });
  });
}

// ---------------------------------------------------------------------------
// UTF-16: определение и декодирование в памяти
// ---------------------------------------------------------------------------
function detectUtf16(buf) {
  if (buf.length >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      return buf.length >= 4 && buf[2] === 0 && buf[3] === 0 ? null : 'le'; // FF FE 00 00 - UTF-32
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) return 'be';
  }
  const n = Math.min(buf.length, 8192) & ~1;
  if (n < 16) return null;
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) evenZeros++;
    if (buf[i + 1] === 0) oddZeros++;
  }
  const units = n / 2;
  if (oddZeros >= units * 0.05 && evenZeros <= oddZeros * 0.2) return 'le';
  if (evenZeros >= units * 0.05 && oddZeros <= evenZeros * 0.2) return 'be';
  return null;
}

function decodeUtf16(buf, kind) {
  let b = buf;
  const bom = (kind === 'le' && b[0] === 0xff && b[1] === 0xfe) || (kind === 'be' && b[0] === 0xfe && b[1] === 0xff);
  if (bom) b = b.subarray(2);
  if (kind === 'be') {
    const copy = Buffer.from(b.subarray(0, b.length & ~1));
    copy.swap16();
    return copy.toString('utf16le');
  }
  return b.toString('utf16le');
}

// Находки в декодированном тексте: [{cat, line}] без повторов (категория + строка).
function scanDecoded(text, matcher) {
  const t = text.normalize('NFC').toLowerCase();
  const starts = [0];
  for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) starts.push(i + 1);
  const seen = new Set();
  const out = [];
  for (const h of matcher(t)) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= h.start) lo = mid;
      else hi = mid - 1;
    }
    const key = `${h.cat}\0${lo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ cat: h.cat, line: lo + 1 });
  }
  return out.sort((a, b) => a.line - b.line);
}

// Потоковое чтение блобов через git cat-file --batch. Для каждого блоба вызывается
// onBlob(sha, buffer|null, kind|null): buffer есть только у файлов UTF-16 разумного размера.
function streamBlobs(top, env, shas, onBlob) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', top, 'cat-file', '--batch'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let pending = Buffer.alloc(0);
    let cur = null;
    const finish = () => {
      const buf = cur.keep ? Buffer.concat(cur.chunks) : null;
      const sha = cur.sha;
      const kind = cur.kind;
      cur = null;
      onBlob(sha, buf, kind);
    };
    const feed = (input) => {
      let data = input;
      while (data.length) {
        if (cur === null) {
          const all = pending.length ? Buffer.concat([pending, data]) : data;
          const nl = all.indexOf(0x0a);
          if (nl < 0) {
            pending = all;
            return;
          }
          const header = all.subarray(0, nl).toString('utf8');
          pending = Buffer.alloc(0);
          data = all.subarray(nl + 1);
          const m = /^([0-9a-f]+) blob (\d+)$/.exec(header);
          if (!m) {
            onBlob(header.split(' ')[0], null, null);
            continue;
          }
          const size = Number(m[2]);
          cur = { sha: m[1], size, got: 0, chunks: [], keep: size <= MAX_DECODE, decided: false, kind: null };
        } else if (cur.got < cur.size) {
          const take = Math.min(cur.size - cur.got, data.length);
          if (cur.keep) cur.chunks.push(data.subarray(0, take));
          cur.got += take;
          data = data.subarray(take);
          if (cur.keep && !cur.decided && cur.got >= Math.min(cur.size, 8192)) {
            cur.decided = true;
            cur.kind = detectUtf16(Buffer.concat(cur.chunks).subarray(0, 8192));
            if (!cur.kind) {
              cur.keep = false;
              cur.chunks = [];
            }
          }
        } else {
          data = data.subarray(1); // завершающий перевод строки
          finish();
        }
      }
    };
    child.stdout.on('data', feed);
    child.on('error', () => reject(new SafeError('Не удалось запустить git cat-file.')));
    child.on('close', (code) => {
      if (cur && cur.got >= cur.size) finish();
      if (code === 0) resolve();
      else reject(new SafeError(`git cat-file завершился с ошибкой (код ${code}).`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(shas.join('\n') + '\n');
  });
}

// ---------------------------------------------------------------------------
// Разбор Golden Dataset и построение шаблонов
// ---------------------------------------------------------------------------
function collectScalars(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const x of node) stack.push(x);
    } else if (node && typeof node === 'object') {
      for (const k of Object.keys(node)) stack.push(node[k]);
    } else if (typeof node === 'string' || typeof node === 'number') {
      out.push(node);
    }
  }
  return out;
}

function groupDigits(digits, sep) {
  return digits.replace(/\B(?=(\d{3})+$)/g, sep);
}

// Варианты написания суммы. I - целая часть, F - дробная (строки из цифр).
// Возвращает null, если число слишком короткое (меньше 4 цифр).
function amountPatterns(I, F) {
  I = I.replace(/^0+(?=\d)/, '');
  F = F.replace(/0+$/, '');
  const hasFrac = F.length > 0;
  const F2 = hasFrac ? F.padEnd(2, '0') : '00';
  if (I.length + (hasFrac ? F2.length : 0) < 4) return null;

  const out = new Set();
  const fracs = new Set([F2]);
  // Без хвостового нуля: 123.40 -> 123.4 (целая часть от трёх цифр, иначе «12.4» даёт лавину).
  if (hasFrac && I.length >= 3) {
    const stripped = F2.replace(/0+$/, '');
    if (stripped) fracs.add(stripped);
  }
  const groupsDot = [I, ...[' ', '\u00a0', '\u202f', ','].map((s) => groupDigits(I, s))];
  const groupsComma = [I, ...[' ', '\u00a0', '\u202f', '.'].map((s) => groupDigits(I, s))];
  for (const f of fracs) {
    for (const g of groupsDot) out.add(`${g}.${f}`);
    for (const g of groupsComma) out.add(`${g},${f}`);
  }
  if (!hasFrac) {
    for (const g of new Set([...groupsDot, ...groupsComma])) out.add(g);
  }
  // Минимальные единицы (копейки/тиыны): 123.40 -> 12340; только если цифр пять и больше.
  if (!hasFrac || F.length <= 2) {
    const minor = (I + F2).replace(/^0+(?=\d)/, '');
    if (minor.length >= 5) out.add(minor);
  }
  return out;
}

// Сумма строкой с валютой: «1 234,50 ₸», «−1 234,50 KZT», «+1234.50 ₸».
// Убираем знак (в том числе U+2212), ₸ ₽, коды KZT/USD/EUR/RUB и пробелы по краям.
const CURRENCY_LEAD = /^(?:[+\-\u2212\u2013]|\s|₸|₽|KZT|USD|EUR|RUB)+/iu;
const CURRENCY_TRAIL = /(?:\s|₸|₽|KZT|USD|EUR|RUB)+$/iu;
const stripCurrency = (s) => s.replace(CURRENCY_LEAD, '').replace(CURRENCY_TRAIL, '');

function parseNumericString(s) {
  const t0 = s.replace(/^[-+]/, '');
  let t = null;
  if (/^\d+(?:[.,]\d+)?$/u.test(t0)) t = t0;
  else if (/^\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/u.test(t0)) t = t0.replace(/ /g, '');
  else if (/^\d{1,3}(?:,\d{3})+\.\d+$/u.test(t0)) t = t0.replace(/,/g, '');
  if (t === null) return null;
  const [I, F = ''] = t.replace(',', '.').split('.');
  return { I, F, plain: /^\d+$/u.test(t0) };
}

function titleCase(s) {
  return s.replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
}

function buildPatterns(scalars, { foldFallback, nameParts }) {
  const sets = new Map([...GROUPS.map((g) => g.key), 'namepre'].map((k) => [k, new Set()]));
  const stats = {
    round: 0,
    roundUnique: new Set(),
    partsCommon: 0,
    strings: 0,
    numbers: 0,
    common: 0,
    commonUnique: new Set(),
    dates: 0,
    datesUnique: new Set(),
    shortStrings: 0,
    shortNumbers: 0,
    nameWords: 0,
  };
  const wordCandidates = new Set();

  const add = (key, value, { variants = true } = {}) => {
    if (!value || /[\0\r\n]/.test(value)) return;
    const set = sets.get(key);
    set.add(value);
    if (!variants) return;
    const nfd = value.normalize('NFD');
    if (nfd !== value) set.add(nfd);
    if (foldFallback && /[^\x00-\x7f]/.test(value)) {
      set.add(value.toUpperCase());
      set.add(titleCase(value));
    }
  };

  const addAmount = (I, F) => {
    const pats = amountPatterns(I, F);
    if (!pats) {
      stats.shortNumbers++;
      return;
    }
    for (const p of pats) add('amount', p, { variants: false });
  };

  for (const v of scalars) {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) continue;
      stats.numbers++;
      const abs = Math.abs(v);
      const plain = abs.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
      const [I, F = ''] = plain.split('.');
      if (isRoundAmount(I, F)) {
        stats.round++;
        stats.roundUnique.add(`${I}.${F.replace(/0+$/, '')}`);
      } else if (Number.isInteger(abs) && abs >= 1e10) {
        add('id', BigInt(abs).toString(), { variants: false });
      } else {
        addAmount(I, F);
      }
      continue;
    }

    stats.strings++;
    const s = norm(v);
    if (s === '') continue;
    const low = s.toLowerCase();
    if (COMMON.has(foldYo(low))) {
      stats.common++;
      stats.commonUnique.add(foldYo(low));
      continue;
    }
    // Даты ГГГГ-ММ-ДД есть в любой выписке: идентификатором не считаются.
    if (ISO_DATE.test(s)) {
      stats.dates++;
      stats.datesUnique.add(s);
      continue;
    }

    const num = parseNumericString(stripCurrency(s));
    if (num) {
      const intOnly = num.F === '' ? num.I : null;
      if (isRoundAmount(num.I, num.F)) {
        stats.round++;
        stats.roundUnique.add(`${num.I}.${num.F.replace(/0+$/, '')}`);
      } else if (num.plain && intOnly !== null && intOnly.length >= 10) {
        add('id', intOnly, { variants: false });
      } else if (num.plain && intOnly !== null && intOnly.length > 1 && intOnly[0] === '0') {
        if (intOnly.length >= 5) add('id', intOnly, { variants: false });
        else stats.shortStrings++;
      } else {
        addAmount(num.I, num.F);
      }
      continue;
    }

    if (low.length < 5) {
      stats.shortStrings++;
      continue;
    }

    const compact = low.replace(/[ \-]/g, '');
    const digitCount = (low.match(/\d/g) || []).length;
    if (/^[0-9a-f]{32,}$/.test(low)) {
      add('hash', low);
    } else if (/\d{10,}/.test(low) || /^\d{10,}$/.test(compact)) {
      add('id', low);
      if (compact !== low && /^\d{10,}$/.test(compact)) add('id', compact);
    } else if (!/\s/.test(low) && digitCount >= 6) {
      add('id', low);
    } else if (low.includes(' ')) {
      // Составное имя: пробелы = любое число пробельных символов + отдельные слова.
      add('namerx', low);
      // Для git grep берём самое длинное слово имени (предфильтр), точное совпадение
      // с любым числом пробельных символов проверяется уже в Node (см. verifyLine).
      add('namepre', low.split(' ').reduce((a, b) => (b.length > a.length ? b : a)));
      if (nameParts) {
        for (const w of low.split(/[^\p{L}]+/u)) {
          if ([...w].length < 5) continue;
          if (COMMON_PARTS.has(foldYo(w))) stats.partsCommon++;
          else wordCandidates.add(w);
        }
      }
    } else {
      add('name', low);
    }
  }

  for (const w of wordCandidates) {
    if (sets.get('name').has(w)) continue; // уже ищется целиком
    add('nameword', w);
    stats.nameWords++;
  }
  return { sets, stats };
}

// Слова имени через «любое число пробельных символов» (\s в JS включает неразрывные пробелы).
// Проверка идёт в Node, а не в regex-движке git: он зависит от локали и платформы.
const RE_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const toJsRegex = (p, flags = 'gu') =>
  new RegExp(p.split(' ').map((w) => w.replace(RE_SPECIAL, '\\$&')).join('\\s+'), flags);

// ---------------------------------------------------------------------------
// Реквизиты, которых может не быть в Golden Dataset: ищутся по форме
// ---------------------------------------------------------------------------
// 1) счёт KZ из 20 знаков: KZ + 2 цифры + 16 букв/цифр, слитно или группами по 4 через пробел;
// 2) «Справка №<цифры>» в любом падеже («Справке №», «Справки №» ...).
// Текст сюда приходит в NFC и нижнем регистре. Явно выдуманные значения пропускаются:
//   - содержат TEST или FAKE;
//   - «нули»: только нули либо нули и одна последняя цифра (0000, 000…001).
const REQ_ACCOUNT_RE = /(?<![0-9a-z])kz\d{2}(?:[ \u00a0]?[0-9a-z]{4}){4}(?![0-9a-z])/gu;
const REQ_REF_RE = /справк\p{L}*[ \t\u00a0]*№[ \t\u00a0]*(\d+)([0-9a-z_-]*)/gu;
const ZERO_FAKE_MIN_TAIL = 6; // «…0001» считается нулевым, если знаков не меньше шести

const isZeroFake = (s) => /^0+$/.test(s) || (s.length >= ZERO_FAKE_MIN_TAIL && /^0+[1-9]$/.test(s));
const isFakeToken = (alnum) => /test|fake/.test(alnum) || isZeroFake(alnum);
const compactKey = (s) => s.toLowerCase().replace(/[\s\u00a0\u202f-]+/gu, '');

// known - значения, которые и так ищутся по Golden (идентификаторы): второй раз не сообщаем.
// fakeSeen - множество пропущенных выдуманных значений (наружу печатается только его размер).
function makeReqFinder(known, fakeSeen) {
  return (text) => {
    const out = [];
    if (text.length < 8) return out;
    for (const m of text.matchAll(REQ_ACCOUNT_RE)) {
      const alnum = m[0].replace(/[^0-9a-z]/g, '');
      if (isFakeToken(alnum.slice(2))) {
        fakeSeen.add(alnum);
        continue;
      }
      if (known.has(alnum)) continue;
      out.push([m.index, m.index + m[0].length]);
    }
    for (const m of text.matchAll(REQ_REF_RE)) {
      const alnum = (m[1] + m[2]).replace(/[^0-9a-z]/g, '');
      if (isFakeToken(alnum)) {
        fakeSeen.add(`№${alnum}`);
        continue;
      }
      if (known.has(m[1])) continue;
      out.push([m.index, m.index + m[0].length]);
    }
    return out;
  };
}

// ---------------------------------------------------------------------------
// Поиск в тексте внутри Node (пути, сообщения, UTF-16) и маскирование путей
// ---------------------------------------------------------------------------
const WORD_CHAR = /[\p{L}\p{N}_]/u;

function findAll(hay, needle, bounded) {
  const ranges = [];
  if (!needle || needle.length > hay.length) return ranges;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) break;
    const end = i + needle.length;
    const okLeft = !bounded || i === 0 || !WORD_CHAR.test(hay[i - 1]);
    const okRight = !bounded || end === hay.length || !WORD_CHAR.test(hay[end]);
    if (okLeft && okRight) ranges.push([i, end]);
    from = i + 1;
  }
  return ranges;
}

// Возвращает функцию text(NFC, нижний регистр) -> [{cat, start, end}].
function buildMatcher(sets, findReq = () => []) {
  const fixed = [];
  const regexes = [];
  for (const g of GROUPS) {
    for (const p of sets.get(g.key)) {
      const pat = p.toLowerCase();
      if (g.regex) regexes.push({ cat: g.cat, re: toJsRegex(pat) });
      else fixed.push({ cat: g.cat, pat, bounded: g.word });
    }
  }
  return (text) => {
    const hits = [];
    for (const f of fixed) {
      for (const [start, end] of findAll(text, f.pat, f.bounded)) hits.push({ cat: f.cat, start, end });
    }
    for (const r of regexes) {
      for (const m of text.matchAll(r.re)) hits.push({ cat: r.cat, start: m.index, end: m.index + m[0].length });
    }
    for (const [start, end] of findReq(text)) hits.push({ cat: REQ, start, end });
    return hits;
  };
}

function makePathScanner(matcher) {
  const cache = new Map();
  return (rawPath) => {
    const hit = cache.get(rawPath);
    if (hit) return hit;
    const shown = rawPath.normalize('NFC');
    const lower = shown.toLowerCase();
    const found = matcher(lower);
    const cats = new Set(found.map((h) => h.cat));
    let masked = shown;
    if (found.length) {
      if (lower.length !== shown.length) {
        masked = '<путь скрыт>';
      } else {
        const ranges = found.map((h) => [h.start, h.end]).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
        const merged = [];
        for (const [s, e] of ranges) {
          const last = merged[merged.length - 1];
          if (last && s <= last[1]) last[1] = Math.max(last[1], e);
          else merged.push([s, e]);
        }
        let out = '';
        let pos = 0;
        for (const [s, e] of merged) {
          out += shown.slice(pos, s) + '***';
          pos = e;
        }
        masked = out + shown.slice(pos);
      }
    }
    const res = { cats, masked };
    cache.set(rawPath, res);
    return res;
  };
}

// ---------------------------------------------------------------------------
// Основная логика
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (!args.golden || !args.repo) throw new SafeError('Нужны оба аргумента: --golden и --repo. Смотрите --help.');

  const env = baseEnv();

  let repoReal;
  let goldenReal;
  try {
    repoReal = fs.realpathSync(args.repo);
    if (!fs.statSync(repoReal).isDirectory()) throw new Error();
  } catch {
    throw new SafeError('Каталог репозитория не найден.');
  }
  try {
    goldenReal = fs.realpathSync(args.golden);
    if (!fs.statSync(goldenReal).isFile()) throw new Error();
  } catch {
    throw new SafeError('Файл Golden Dataset не найден.');
  }

  const topRes = gitSync(['rev-parse', '--show-toplevel'], { cwd: repoReal, env });
  if (topRes.status !== 0) throw new SafeError('Указанный каталог не является git-репозиторием.');
  const top = fs.realpathSync(topRes.stdout.trim());

  const rel = path.relative(top, goldenReal);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new SafeError('Golden Dataset лежит внутри репозитория. Перенесите файл за пределы репозитория.');
  }

  let scalars;
  try {
    const text = fs.readFileSync(goldenReal, 'utf8').replace(/^\uFEFF/, '');
    scalars = collectScalars(JSON.parse(text));
  } catch {
    // Текст SyntaxError может содержать фрагмент файла, поэтому его не печатаем.
    throw new SafeError('Не удалось прочитать Golden Dataset как JSON.');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-leaks-'));
  const cleanup = () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      cleanup();
      process.exit(2);
    });
  }

  try {
    fs.chmodSync(tmp, 0o700);
    const fold = probeUnicodeFold(tmp, env);
    const gEnv = fold.env;
    const { sets, stats } = buildPatterns(scalars, { foldFallback: !fold.ok, nameParts: args.nameParts });

    const total = GROUPS.reduce((n, g) => n + sets.get(g.key).size, 0);
    if (total === 0) {
      throw new SafeError(
        'В Golden Dataset нет значений, подходящих для поиска ' +
          `(пропущено: круглых сумм ${stats.round}, общих слов ${stats.common}, дат ${stats.dates}, ` +
          `слишком коротких строк ${stats.shortStrings}, чисел ${stats.shortNumbers}).`,
      );
    }

    // Файлы шаблонов: только во временной папке, права 0600.
    const patFiles = new Map();
    for (const g of GROUPS) {
      const set = sets.get(g.verify ? 'namepre' : g.key);
      if (!set.size) continue;
      const lines = [...set];
      const file = path.join(tmp, `patterns-${patFiles.size}.txt`);
      fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      patFiles.set(g.key, file);
    }

    // Реквизиты по форме: предфильтр для git grep (см. grepGroups), точная проверка в Node.
    const reqKnown = new Set([...sets.get('id')].map(compactKey));
    const reqFakeSeen = new Set();
    const findReq = makeReqFinder(reqKnown, reqFakeSeen);
    const reqLine = (text) => findReq(text.normalize('NFC').toLowerCase()).length > 0;
    const sprPre = new Set(['справк']);
    if (!fold.ok) {
      sprPre.add('СПРАВК');
      sprPre.add('Справк');
    }
    const reqGroups = [
      { key: 'reqacct', fixed: false, lines: ['kz[0-9][0-9]'] },
      { key: 'reqref', fixed: true, lines: [...sprPre] },
    ];
    for (const g of reqGroups) {
      const file = path.join(tmp, `patterns-${patFiles.size}.txt`);
      fs.writeFileSync(file, g.lines.join('\n') + '\n', { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      patFiles.set(g.key, file);
    }

    const matcher = buildMatcher(sets, findReq);
    const scanPath = makePathScanner(matcher);

    // --- состояние и учёт ---
    const counts = new Map(CATS.map((c) => [c, { worktree: 0, history: 0, paths: 0, meta: 0 }]));
    const commitsWithHits = new Set();
    const printed = [];
    let totalHits = 0;
    const record = (cat, where, commit, p, line, kind) => {
      totalHits++;
      const c = counts.get(cat);
      if (kind === 'path') c.paths++;
      else if (kind === 'message' || kind === 'author') c.meta++;
      else if (commit) c.history++;
      else c.worktree++;
      if (commit) commitsWithHits.add(commit);
      if (printed.length < args.maxPrint) {
        if (kind === 'message') printed.push(`${cat}\t${where}\t[сообщение]`);
        else if (kind === 'author') printed.push(`${cat}\t${where}\t[автор]`);
        else if (kind === 'path') printed.push(`${cat}\t${where}\t${scanPath(p).masked}\t[имя файла]`);
        else printed.push(`${cat}\t${where}\t${scanPath(p).masked}:${line}`);
      }
    };

    // Бинарные файлы, не проверенные по содержимому: путь -> где (WORKTREE или короткий хеш).
    const unchecked = new Map();
    const markUnchecked = (p, where, order) => {
      const prev = unchecked.get(p);
      if (!prev || (where !== 'WORKTREE' && prev.where !== 'WORKTREE' && order < prev.order) || (where === 'WORKTREE' && prev.where !== 'WORKTREE')) {
        unchecked.set(p, { where, order });
      }
    };
    const isNodeModules = (p) => p.startsWith('node_modules/') || p.includes('/node_modules/');

    // Полные составные имена: строка проходит, если слова идут через любое число пробельных символов.
    const verifyRes = [...new Set([...sets.get('namerx')].map((x) => x.normalize('NFC').toLowerCase()))].map((x) => toJsRegex(x, 'u'));
    const verifyLine = (text) => {
      const t = text.normalize('NFC').toLowerCase();
      return verifyRes.some((re) => re.test(t));
    };

    const nameSeen = new Set(); // имена ищутся тремя проходами: одну строку считаем один раз
    const reqSeen = new Set(); // реквизиты: два предфильтра могут дать одну строку дважды

    const grepReq = async (revs) => {
      for (const g of reqGroups) {
        const batches = revs ? chunk(revs, 100) : [null];
        for (const batch of batches) {
          await runGrep({
            top,
            env: gEnv,
            patFile: patFiles.get(g.key),
            fixed: g.fixed,
            word: false,
            revs: batch,
            lines: true,
            onRecord: (r) => {
              if (!reqLine(r.text)) return;
              const key = `${r.commit || 'W'}\0${r.path}\0${r.line}`;
              if (reqSeen.has(key)) return;
              reqSeen.add(key);
              record(REQ, r.where, r.commit, r.path, r.line, 'content');
            },
          });
        }
      }
    };

    const grepGroups = async (revs) => {
      await grepReq(revs);
      for (const g of GROUPS) {
        const pf = patFiles.get(g.key);
        if (!pf) continue;
        const batches = revs ? chunk(revs, 100) : [null];
        for (const batch of batches) {
          let last = '';
          await runGrep({
            top,
            env: gEnv,
            patFile: pf,
            fixed: true,
            word: g.word,
            revs: batch,
            lines: Boolean(g.verify),
            onRecord: (r) => {
              if (g.verify && !verifyLine(r.text)) return;
              const key = `${r.commit || 'W'}\0${r.path}\0${r.line}`;
              if (key === last) return;
              last = key;
              if (g.cat === NAME) {
                if (nameSeen.has(key)) return;
                nameSeen.add(key);
              }
              record(g.cat, r.where, r.commit, r.path, r.line, 'content');
            },
          });
        }
      }
    };

    // --- рабочее дерево: содержимое, пути ---
    await grepGroups(null);

    const ls = gitSync(['ls-files', '-z'], { cwd: top, env });
    if (ls.status !== 0) throw new SafeError('git ls-files завершился с ошибкой.');
    let pathsChecked = 0;
    for (const p of ls.stdout.split('\0')) {
      if (!p || isNodeModules(p)) continue;
      pathsChecked++;
      for (const cat of scanPath(p).cats) record(cat, 'WORKTREE', null, p, 0, 'path');
    }

    // --- рабочее дерево: бинарные файлы (git считает бинарным -> в numstat «-») ---
    const emptyTree = gitSync(['hash-object', '-t', 'tree', '--stdin'], { cwd: top, env, input: '' }).stdout.trim();
    const wtDiff = gitSync(
      ['-c', 'core.quotepath=false', 'diff', '--numstat', '-z', '--no-renames', '--ignore-submodules=all', emptyTree],
      { cwd: top, env },
    );
    if (wtDiff.status !== 0) throw new SafeError('git diff завершился с ошибкой.');
    for (const rec of wtDiff.stdout.split('\0')) {
      const m = /^-\t-\t([\s\S]+)$/.exec(rec);
      if (!m || isNodeModules(m[1])) continue;
      const p = m[1];
      let st;
      try {
        st = fs.lstatSync(path.join(top, p));
      } catch {
        continue; // файла в рабочей копии уже нет
      }
      if (!st.isFile()) continue;
      let kind = null;
      let buf = null;
      if (st.size <= MAX_DECODE) {
        buf = fs.readFileSync(path.join(top, p));
        kind = detectUtf16(buf);
      }
      if (!kind) {
        markUnchecked(p, 'WORKTREE', 0);
        continue;
      }
      for (const h of scanDecoded(decodeUtf16(buf, kind), matcher)) record(h.cat, 'WORKTREE', null, p, h.line, 'content');
    }

    // --- история ---
    const revList = gitSync(['rev-list', '--all'], { cwd: top, env });
    if (revList.status !== 0) throw new SafeError('git rev-list завершился с ошибкой.');
    const commits = revList.stdout.split('\n').filter((l) => /^[0-9a-f]{40,64}$/.test(l));
    const warnings = [];
    const shallow = gitSync(['rev-parse', '--is-shallow-repository'], { cwd: top, env });
    if (shallow.status === 0 && shallow.stdout.trim() === 'true') {
      warnings.push('Репозиторий неполный (shallow): история проверена только частично.');
    }
    if (!fold.ok) {
      warnings.push('git grep -i не сворачивает регистр кириллицы: использованы варианты регистра шаблонов (строчные, ПРОПИСНЫЕ, Заглавные).');
    }
    if (commits.length === 0) warnings.push('В репозитории нет коммитов: проверена только рабочая копия.');

    if (commits.length) {
      await grepGroups(commits);

      // --- история: пути и бинарные файлы (один проход git log --raw --numstat) ---
      const log = gitSync(
        ['-c', 'core.quotepath=false', 'log', '--all', '--no-renames', '--raw', '--numstat', '--no-abbrev', '--format=%x01%H'],
        { cwd: top, env },
      );
      if (log.status !== 0) throw new SafeError('git log завершился с ошибкой.');
      const seenPaths = new Set();
      const blobPairs = new Map(); // sha блоба -> [{commit, path, order}]
      let cur = null;
      let raws = new Map();
      let order = 0;
      for (const line of log.stdout.split('\n')) {
        if (line.startsWith('\u0001')) {
          cur = line.slice(1).trim();
          raws = new Map();
          order++;
          continue;
        }
        if (!line || !cur) continue;
        const rm = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)\t(.*)$/.exec(line);
        if (rm) {
          raws.set(rm[6], { mode: rm[2], sha: rm[4], status: rm[5] });
          if (!isNodeModules(rm[6])) {
            const key = `${cur}\0${rm[6]}`;
            if (!seenPaths.has(key)) {
              seenPaths.add(key);
              pathsChecked++;
              for (const cat of scanPath(rm[6]).cats) record(cat, cur.slice(0, 8), cur, rm[6], 0, 'path');
            }
          }
          continue;
        }
        const nm = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(line);
        if (nm && nm[1] === '-' && nm[2] === '-' && !isNodeModules(nm[3])) {
          const r = raws.get(nm[3]);
          if (r && r.status !== 'D' && r.mode !== '160000' && !/^0+$/.test(r.sha)) {
            if (!blobPairs.has(r.sha)) blobPairs.set(r.sha, []);
            blobPairs.get(r.sha).push({ commit: cur, path: nm[3], order });
          }
        }
      }

      if (blobPairs.size) {
        await streamBlobs(top, gEnv, [...blobPairs.keys()], (sha, buf, kind) => {
          const pairs = blobPairs.get(sha) || [];
          if (!buf || !kind) {
            for (const pr of pairs) markUnchecked(pr.path, pr.commit.slice(0, 8), pr.order);
            return;
          }
          const hits = scanDecoded(decodeUtf16(buf, kind), matcher);
          for (const pr of pairs) {
            for (const h of hits) record(h.cat, pr.commit.slice(0, 8), pr.commit, pr.path, h.line, 'content');
          }
        });
      }

      // --- история: сообщения коммитов и имена/email авторов ---
      const metaSeen = new Set();
      const recordMeta = (cat, where, commit, kind) => {
        const k = `${where}\0${kind}\0${cat}`;
        if (metaSeen.has(k)) return;
        metaSeen.add(k);
        record(cat, where, commit, '', 0, kind);
      };
      const metaCats = (text) => new Set(matcher(text.normalize('NFC').toLowerCase()).map((h) => h.cat));

      const msgLog = gitSync(['log', '--all', '-z', '--format=%H%x1f%an%x1f%ae%x1f%B'], { cwd: top, env });
      if (msgLog.status !== 0) throw new SafeError('git log завершился с ошибкой.');
      for (const rec of msgLog.stdout.split('\0')) {
        const parts = rec.split('\x1f');
        if (parts.length < 4) continue;
        const h = parts[0].trim();
        if (!/^[0-9a-f]{40,64}$/.test(h)) continue;
        for (const c of metaCats(`${parts[1]}\n${parts[2]}`)) recordMeta(c, h.slice(0, 8), h, 'author');
        for (const c of metaCats(parts.slice(3).join('\x1f'))) recordMeta(c, h.slice(0, 8), h, 'message');
      }

      // --- аннотированные теги: сообщение и тегер ---
      const tagOut = gitSync(
        ['for-each-ref', '--format=%(objecttype)%1f%(objectname)%1f%(taggername)%1f%(taggeremail)%1f%(contents)%00', 'refs/tags'],
        { cwd: top, env },
      );
      if (tagOut.status !== 0) throw new SafeError('git for-each-ref завершился с ошибкой.');
      for (const rec of tagOut.stdout.split('\0')) {
        const parts = rec.replace(/^\n/, '').split('\x1f');
        if (parts.length < 5 || parts[0] !== 'tag') continue;
        const h = parts[1].trim();
        if (!/^[0-9a-f]{40,64}$/.test(h)) continue;
        for (const c of metaCats(`${parts[2]}\n${parts[3]}`)) recordMeta(c, h.slice(0, 8), null, 'author');
        for (const c of metaCats(parts.slice(4).join('\x1f'))) recordMeta(c, h.slice(0, 8), null, 'message');
      }
    }

    // --- вывод ---
    const out = [];
    out.push('Проверка утечек: результат');
    out.push('');
    if (printed.length) {
      out.push('Находки (категория, где, путь:строка):');
      out.push(...printed);
      if (totalHits > printed.length) {
        out.push(`... не показано ещё ${totalHits - printed.length} (увеличьте --max-print)`);
      }
      out.push('');
    }
    if (unchecked.size) {
      out.push(`Не проверено по содержимому: ${unchecked.size} бинарных файлов`);
      out.push('(бинарные файлы, кроме UTF-16, git grep не читает; UTF-16 декодируется и проверяется)');
      const items = [...unchecked.entries()].slice(0, args.maxPrint);
      for (const [p, v] of items) out.push(`${v.where}\t${scanPath(p).masked}`);
      if (unchecked.size > items.length) out.push(`... не показано ещё ${unchecked.size - items.length}`);
      out.push('');
    }
    for (const w of warnings) out.push(`Предупреждение: ${w}`);
    if (warnings.length) out.push('');
    out.push(`Значений в Golden Dataset: строк ${stats.strings}, чисел ${stats.numbers}`);
    const inCat = (cat) => GROUPS.filter((g) => g.cat === cat && g.key !== 'nameword').reduce((n, g) => n + sets.get(g.key).size, 0);
    out.push(`Шаблонов: ${GOLDEN_CATS.map((c) => `${c} ${inCat(c)}`).join(', ')}`);
    out.push(`Добавлено шаблонов слов из составных имён: ${stats.nameWords}${args.nameParts ? '' : ' (отключено --no-name-parts)'}`);
    out.push(`Пропущено как общие слова в частях имён: ${stats.partsCommon}`);
    out.push(`Пропущено как слишком короткие: строк ${stats.shortStrings}, чисел ${stats.shortNumbers}`);
    out.push(`Пропущено как даты ГГГГ-ММ-ДД: ${stats.dates} (уникальных: ${stats.datesUnique.size})`);
    out.push(`Встроенные шаблоны реквизитов (счёт KZ из 20 знаков, «Справка №»): 2; пропущено как выдуманные: уникальных ${reqFakeSeen.size}`);
    out.push(`Проверено коммитов: ${commits.length}, путей: ${pathsChecked}`);
    out.push(`Находок всего: ${totalHits}, коммитов с находками: ${commitsWithHits.size}`);
    for (const cat of CATS) {
      const c = counts.get(cat);
      out.push(`  ${cat}: рабочая копия ${c.worktree}, история ${c.history}, в именах файлов ${c.paths}, в сообщениях и у авторов ${c.meta}`);
    }
    if (totalHits > 0) {
      out.push(
        unchecked.size
          ? `Итог: найдены совпадения; кроме того, ${unchecked.size} бинарных файлов не проверены по содержимому (код 1).`
          : 'Итог: найдены совпадения (код 1).',
      );
    } else if (unchecked.size) {
      out.push(`Итог: находок нет, но ${unchecked.size} бинарных файлов не проверены по содержимому (код 1).`);
    } else {
      out.push('Итог: находок нет (код 0).');
    }
    // Пропущенное не считается находкой, но число показываем (только числа, без значений).
    out.push(`Пропущено как круглые суммы: ${stats.round} (уникальных: ${stats.roundUnique.size})`);
    out.push(`Пропущено как общие слова: ${stats.common} (уникальных: ${stats.commonUnique.size})`);
    console.log(out.join('\n'));
    return totalHits === 0 && unchecked.size === 0 ? 0 : 1;
  } finally {
    cleanup();
  }
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

function fail(message) {
  process.stderr.write(`Ошибка: ${message}\n`);
  process.exit(2);
}

process.on('uncaughtException', () => fail('непредвиденная ошибка (подробности скрыты, чтобы не раскрыть данные).'));
process.on('unhandledRejection', () => fail('непредвиденная ошибка (подробности скрыты, чтобы не раскрыть данные).'));

try {
  process.exitCode = await main();
} catch (e) {
  fail(e instanceof SafeError ? e.message : 'непредвиденная ошибка (подробности скрыты, чтобы не раскрыть данные).');
}

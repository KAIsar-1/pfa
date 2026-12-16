// Экран «Импорт» (проверочный): PDF -> парсер -> Normalizer -> Validator -> предпросмотр.
// Ничего не записывается: ни в Google Sheets, ни в localStorage. Данные живут только в памяти страницы.
// Все данные из выписки выводятся через textContent, не через innerHTML.
import { readPdf, PdfReadError } from '../js/pdf-engine.js';
import { pickParser } from '../parsers/registry.js';
import { normalizeTransaction, computeFingerprint, NormalizationError } from '../js/normalizer.js';
import { validateTransaction, validateImport } from '../js/validator.js';
import { findDuplicates } from '../js/duplicate-check.js';
import { chainExpected } from '../js/statement-chain.js';

const TYPE_LABEL = { Expense: 'Расход', Income: 'Доход', Transfer: 'Перевод', Refund: 'Возврат', CashWithdrawal: 'Наличные', Investment: 'Инвестиция' };

const newId = () => globalThis.crypto.randomUUID();

/**
 * Чистая логика без DOM: результат адаптера парсера -> черновики, сверка и дубликаты.
 * Ничего не пишет. Дубликаты ищет настоящий js/duplicate-check.js: он сравнивает
 * черновики с `existing` (подтверждённые операции, когда будет подключён Google Sheets)
 * и друг с другом внутри одного файла. Решение по каждому совпадению остаётся Pending.
 */
export async function buildPreviewFromParsed(out, { now = new Date(), existing = [], importId = newId(), idFactory = newId, imports, bank } = {}) {
  // Остаток на начало из прошлой выписки (Forte, Home Credit). imports не передан — как раньше.
  if (imports !== undefined && !(Array.isArray(out.accounts) && out.accounts.length > 1)) {
    const ownBank = out.parsed[0]?.bank ?? bank ?? '';
    out = { ...out, expected: chainExpected(out.expected, { bank: ownBank, accountId: out.info?.accountNumber ?? '', imports }) };
  }
  const drafts = [];
  const rejected = [];
  for (let i = 0; i < out.parsed.length; i += 1) {
    try {
      const tx = normalizeTransaction(out.parsed[i]);
      const fingerprint = await computeFingerprint(tx);
      drafts.push({ draftId: idFactory(), tx, fingerprint, check: validateTransaction(tx, { today: now }) });
    } catch (error) {
      if (!(error instanceof NormalizationError)) throw error;
      rejected.push({ index: i, error: error.message });
    }
  }
  const expected = { ...out.expected, unrecognizedRowCount: out.expected.unrecognizedRowCount + rejected.length };
  const report = validateImport(drafts.map((d) => d.tx), expected);
  const duplicates = findDuplicates(
    drafts.map((d) => ({ draftId: d.draftId, ...d.tx, fingerprint: d.fingerprint })),
    existing,
    { importId, idFactory },
  );
  const preview = { importId, info: out.info, drafts, rejected, unmapped: out.unmapped, warnings: out.warnings, report, duplicates };
  return Array.isArray(out.accounts) && out.accounts.length > 1 ? splitByAccount(preview, out, { idFactory }) : preview;
}

/**
 * Мультивалютная карта (Freedom): один PDF, несколько счетов. Каждая часть — предпросмотр одного счёта
 * со своей сверкой и остатком; запись идёт по частям (commitImport). Сводный отчёт: ошибки и
 * предупреждения всех счетов, итоги основного (первого) счёта, число операций — всех.
 */
function splitByAccount(preview, out, { idFactory }) {
  // Счёт из шапки без операций (у Halyk в шапке все валюты договора) не записывается отдельным импортом,
  // если по нему и сверять нечего: остаток не менялся и итогов нет.
  const moved = (account) => {
    const e = account.expected ?? {};
    const nonZero = (v) => v !== null && v !== undefined && Number(v) !== 0;
    return e.openingBalance !== e.closingBalance || nonZero(e.totalCredit) || nonZero(e.totalDebit);
  };
  const used = out.accounts.filter((account, index) => index === 0 || moved(account) || preview.drafts.some((d) => d.tx.accountId === account.accountNumber));
  const parts = used.map((account, index) => {
    const own = preview.drafts.filter((d) => d.tx.accountId === account.accountNumber);
    const ids = new Set(own.map((d) => d.draftId));
    const main = index === 0;
    const expected = main ? { ...account.expected, unrecognizedRowCount: account.expected.unrecognizedRowCount + preview.rejected.length } : account.expected;
    return {
      importId: main ? preview.importId : idFactory(),
      info: { ...out.info, accountNumber: account.accountNumber, closingBalance: account.closingBalance, currency: account.currency },
      currency: account.currency,
      drafts: own,
      rejected: main ? preview.rejected : [],
      unmapped: main ? preview.unmapped : [],
      warnings: main ? preview.warnings : [],
      report: validateImport(own.map((d) => d.tx), expected),
      duplicates: preview.duplicates.filter((r) => ids.has(r.draftId)),
    };
  });
  const checks = parts.flatMap((part, index) => part.report.checks.map((c) => (index === 0 ? c : { ...c, message: `Счёт ${part.currency}: ${c.message}` })));
  const report = {
    canAutoComplete: parts.every((part) => part.report.canAutoComplete),
    checks,
    totals: { ...parts[0].report.totals, count: preview.drafts.length },
  };
  const accounts = parts.map((part) => ({ currency: part.currency, accountNumber: part.info.accountNumber, closingBalance: part.info.closingBalance, count: part.drafts.length, credit: part.report.totals.credit, debit: part.report.totals.debit }));
  return { ...preview, report, parts, accounts };
}

/** Банк выписки по тексту PDF: первый парсер из parsers/registry.js, который узнал выписку. */
export function detectBank(pages) {
  return pickParser(pages).BANK;
}

/** Страницы PDF -> предпросмотр (парсер банка + проверка дубликатов). */
export async function buildPreview(pages, options = {}) {
  const parser = pickParser(pages);
  return buildPreviewFromParsed(parser.parse(pages), { bank: parser.BANK, ...options });
}

export function formatMinor(minor) {
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100).toLocaleString('ru-RU');
  return `${minor < 0 ? '−' : ''}${whole},${String(abs % 100).padStart(2, '0')} ₸`;
}

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};

function showStatus(text, kind = 'info') {
  const box = $('status');
  box.textContent = text;
  box.className = `status ${kind}`;
  box.hidden = !text;
}

function renderResult(preview, file) {
  const { report, drafts, info } = preview;
  const t = report.totals;
  const mismatch = t.balanceMismatch;

  const summary = $('summary');
  summary.replaceChildren();
  const items = [
    ['Операций', String(t.count)],
    ['Поступления', formatMinor(t.credit)],
    ['Списания', formatMinor(-t.debit)],
    ['Остаток по выписке', info.closingBalance ? formatMinor(Math.round(Number(info.closingBalance) * 100)) : '—'],
    ['Расчётный остаток', t.calculatedClosing == null ? '—' : formatMinor(t.calculatedClosing)],
    ['Расхождение', mismatch == null ? '—' : formatMinor(mismatch)],
  ];
  for (const [label, value] of items) {
    const card = el('div', 'metric');
    card.append(el('span', 'metric-label', label), el('span', 'metric-value', value));
    summary.append(card);
  }

  const verdict = $('verdict');
  verdict.replaceChildren();
  if (report.canAutoComplete) {
    verdict.className = 'status ok';
    verdict.textContent = 'Сходится с выпиской: количество, списания, поступления и остаток.';
  } else {
    verdict.className = 'status bad';
    verdict.append(el('strong', null, 'Импорт нельзя завершить автоматически.'));
    const list = el('ul');
    for (const c of report.checks) list.append(el('li', null, c.message));
    verdict.append(list);
  }

  const day = (iso) => iso.split('-').reverse().join('.');
  $('meta').textContent = `${file.name} · ${day(info.periodStart)} — ${day(info.periodEnd)}`;

  const duplicateDraftIds = new Set(preview.duplicates.map((x) => x.draftId));
  const body = $('rows');
  body.replaceChildren();
  for (const d of drafts) {
    const tr = el('tr');
    const debit = d.tx.direction === 'Debit';
    tr.append(
      el('td', null, d.tx.date.split('-').reverse().join('.')),
      el('td', debit ? 'amount neg' : 'amount pos', `${debit ? '−' : '+'}${formatMinor(d.tx.amountMinor)}`),
      el('td', null, TYPE_LABEL[d.tx.type] ?? d.tx.type),
      el('td', 'desc', d.tx.description),
      el('td', d.check.status === 'Review' ? 'chip review' : 'chip', d.check.status),
      el('td', duplicateDraftIds.has(d.draftId) ? 'chip review' : 'chip', duplicateDraftIds.has(d.draftId) ? 'Возможный дубликат' : '—'),
    );
    body.append(tr);
  }
  renderDuplicates(preview);
  $('result').hidden = false;
}

const METHOD_LABEL = { Fingerprint: 'Fingerprint', SourceID: 'ID банка', Composite: 'Составной' };
const DECISION_LABEL = { Pending: 'Ждёт решения', ConfirmedDuplicate: 'Дубликат', NotDuplicate: 'Не дубликат' };

function renderDuplicates({ duplicates, drafts }) {
  const byId = new Map(drafts.map((d) => [d.draftId, d]));
  const box = $('duplicates');
  const body = $('duplicate-rows');
  body.replaceChildren();
  box.hidden = duplicates.length === 0;
  $('duplicates-title').textContent = duplicates.length === 0
    ? 'Дубликаты не найдены'
    : `Возможные дубликаты: ${duplicates.length}. Ничего не удаляется, решение за вами.`;
  $('duplicates-empty').hidden = duplicates.length !== 0;
  for (const dup of duplicates) {
    const d = byId.get(dup.draftId);
    if (!d) continue;
    const within = dup.matchDetails?.withinImport;
    const tr = el('tr');
    tr.append(
      el('td', null, d.tx.date.split('-').reverse().join('.')),
      el('td', 'amount', formatMinor(d.tx.amountMinor)),
      el('td', 'desc', d.tx.description),
      el('td', null, METHOD_LABEL[dup.matchMethod] ?? dup.matchMethod),
      el('td', 'amount', `${Math.round(dup.matchScore * 100)}%`),
      el('td', null, within ? 'Повтор внутри этого файла' : 'Уже есть в реестре'),
      el('td', 'chip review', DECISION_LABEL[dup.decision] ?? dup.decision),
    );
    body.append(tr);
  }
}

const ERROR_TEXT = { NO_PDFJS: 'Не загрузилась библиотека PDF.js. Проверьте интернет и обновите страницу.' };

async function handleFile(file) {
  $('result').hidden = true;
  if (!file) return;
  showStatus('Читаю PDF…');
  try {
    const workerSrc = document.querySelector('meta[name="pdfjs-worker"]')?.content;
    const { pages } = await readPdf(file, { workerSrc });
    const preview = await buildPreview(pages);
    showStatus('');
    renderResult(preview, file);
  } catch (error) {
    // В сообщение попадает только наш текст, содержимое выписки — никогда.
    const text = error instanceof PdfReadError ? (ERROR_TEXT[error.code] ?? error.message) : error.message;
    showStatus(text || 'Не удалось обработать файл.', 'bad');
  }
}

if (typeof document !== 'undefined' && document.getElementById('file')) {
  $('file').addEventListener('change', (e) => handleFile(e.target.files[0]));
  $('cancel').addEventListener('click', () => {
    $('file').value = '';
    $('result').hidden = true;
    showStatus('');
  });
}

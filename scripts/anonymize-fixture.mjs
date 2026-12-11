#!/usr/bin/env node
/**
 * Local Kaspi Gold positioned-text fixture anonymizer.
 * Node.js 20+. No source statement is uploaded or transmitted.
 *
 * Input: PDF.js positioned pages JSON, or a PDF when pdfjs-dist is installed.
 * Output: positioned-pages JSON preserving page count, item count, coordinates,
 * table columns, line wrapping and page breaks.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, xs) => {
  if (v.startsWith('--')) a.push([v.slice(2), xs[i + 1]?.startsWith('--') ? '' : (xs[i + 1] ?? '')]);
  return a;
}, []));
const input = args.input;
const output = args.output;
const seed = args.seed || 'pfa-demo';
if (!input || !output) {
  console.error('Usage: node scripts/anonymize-fixture.mjs --input <statement.pdf|pages.json> --output <anonymized.positioned-pages.json> [--seed demo]');
  process.exit(2);
}

function rngFromSeed(seedText) {
  let s = 2166136261;
  for (const c of seedText) s = Math.imul(s ^ c.charCodeAt(0), 16777619);
  return () => {
    s += 0x6D2B79F5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = rngFromSeed(seed);
const pick = xs => xs[Math.floor(rnd() * xs.length)];
const fakeDescriptions = [
  'Магазин Север', 'Кофейня Лист', 'Такси Город', 'Маркет Уют',
  'Сервис Онлайн', 'Аптека Рядом', 'Пекарня Тёплая', 'Покупка Тест'
];
const fakePeople = [
  'Тестовый Получатель А',
  'Тестовый Получатель Б',
  'Тестовый Получатель В',
  'Тестовый Получатель Г',
  'Тестовый Получатель Д',
];
const money = n => {
  const sign = n < 0 ? '-' : '+';
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign} ${String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${cents} ₸`;
};
const moneyValue = n => {
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100).toLocaleString('ru-RU').replace(/\u00a0/g, ' ');
  return `${whole},${String(abs % 100).padStart(2, '0')}`;
};
const isBalanceAmountCell = cell => /^(?:[₸$€]\s*)?[+-]?\s*[\d][\d\s]*[,.]\d{2}\s*(?:[₸$€])?$/.test(String(cell?.text ?? '').trim());
const balanceCurrency = cell => String(cell?.text ?? '').match(/[₸$€]/)?.[0] ?? '₸';
const balanceAmountForCurrency = (minor, currency) => {
  // Fixed display-only rates keep the synthetic certificate internally plausible.
  if (currency === '$') return Math.round(minor / 500);
  if (currency === '€') return Math.round(minor / 550);
  return minor;
};
const replaceBalanceCell = (cell, minor) => {
  const original = String(cell?.text ?? '').trim();
  const currency = balanceCurrency(cell);
  const value = moneyValue(minor);
  const sign = original.startsWith('-') ? '- ' : original.startsWith('+') ? '+ ' : '';
  const replacement = /^[₸$€]/.test(original)
    ? `${currency} ${value}`
    : `${sign}${value}${/[₸$€]$/.test(original) ? ` ${currency}` : ''}`;
  replaceCell(cell, replacement);
};
const parseMoney = s => {
  const m = String(s).replace(/\u00a0/g, ' ').match(/^([+-])\s*([\d\s]+)[,.](\d{1,2})\s*₸?$/);
  if (!m) return null;
  const n = Number(m[2].replace(/\s/g, '')) * 100 + Number(m[3].padEnd(2, '0'));
  return m[1] === '-' ? -n : n;
};
const replaceCell = (cell, value) => {
  if (!cell?.refs?.length) return;
  cell.refs[0].str = value;
  // Keep the cell's original horizontal footprint so neighbouring columns
  // remain separated when the positioned fixture is grouped again.
  cell.refs[0].width = cell.w;
  for (const item of cell.refs.slice(1)) item.str = '';
};
const norm = s => String(s).toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

function makeLines(page) {
  const items = page.items.map((item, index) => ({ item, index, x: Number(item.transform?.[4] ?? 0), y: Number(item.transform?.[5] ?? 0), w: Number(item.width ?? 0), str: String(item.str ?? '').trim() }))
    .filter(x => x.str).sort((a,b) => b.y-a.y || a.x-b.x);
  const lines = [];
  for (const it of items) {
    let line = lines.at(-1);
    if (!line || Math.abs(line.y-it.y)>3) { line={y:it.y,items:[]}; lines.push(line); }
    line.items.push(it);
  }
  return lines.map(line => {
    const sorted=[...line.items].sort((a,b)=>a.x-b.x), cells=[];
    for (const it of sorted) {
      const prev=cells.at(-1);
      if (prev && it.x-(prev.x+prev.w)<=12) { prev.text += ' '+it.str; prev.w=Math.max(prev.w,it.x+it.w-prev.x); prev.refs.push(it.item); }
      else cells.push({text:it.str,x:it.x,w:it.w,refs:[it.item]});
    }
    return {y:line.y,cells,text:cells.map(c=>c.text).join(' ').replace(/\s+/g,' ').trim()};
  });
}
function isDate(s) { return /^\d{2}\.\d{2}\.\d{2}$/.test(s); }
function amountCell(cell) { return parseMoney(cell?.text ?? ''); }

let pages;
const ext = path.extname(input).toLowerCase();
if (ext === '.pdf') {
  let pdfjs;
  try { pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs'); }
  catch { throw new Error('Для PDF установите локально: npm install --save-dev pdfjs-dist. Либо передайте уже извлечённый positioned-pages JSON.'); }
  const bytes = new Uint8Array(await fs.readFile(input));
  const doc = await pdfjs.getDocument({ data: bytes, disableFontFace: true }).promise;
  pages = [];
  for (let pageNumber=1; pageNumber<=doc.numPages; pageNumber++) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    pages.push({ pageNumber, items: content.items.filter(x => typeof x.str === 'string').map(x => ({
      str:x.str, width:x.width, height:x.height, transform:x.transform
    })) });
  }
} else {
  pages = JSON.parse(await fs.readFile(input,'utf8'));
}
if (!Array.isArray(pages) || !pages.length || pages.some(p=>!Array.isArray(p.items))) {
  throw new Error('Ожидался массив страниц с items[].');
}

// Find the one Kaspi transaction-table header and resolve column starts.
let columns = null, tableStarted = false;
for (const page of pages) {
  const lines = makeLines(page);
  const header = lines.find(l => ['Дата','Сумма','Операция','Детали'].every(h=>norm(l.text).includes(norm(h))));
  if (header) {
    const findX = alias => header.cells.find(c=>norm(c.text).includes(norm(alias)))?.x;
    columns = { date:findX('Дата'), amount:findX('Сумма'), type:findX('Операция'), description:findX('Детали') };
    tableStarted = true;
    break;
  }
}
if (!columns || Object.values(columns).some(v=>v==null)) throw new Error('Не удалось найти заголовок таблицы Kaspi Gold. Файл не изменён.');

let tx = [], continuationRefs = [], opening = 0;
for (const page of pages) {
  const lines = makeLines(page);
  let active = false;
  for (const line of lines) {
    const c=line.cells;
    const dateCell=c[0];
    const isRow = c.length>=4 && isDate(dateCell?.text) && Math.abs(dateCell.x-columns.date)<=25;
    if (isRow) {
      active=true;
      const amt=c.find(x=>Math.abs(x.x-columns.amount)<=30) ?? c[1];
      const type=c.find(x=>Math.abs(x.x-columns.type)<=30) ?? c[2];
      const desc=c.find(x=>Math.abs(x.x-columns.description)<=35) ?? c[3];
      const original=amountCell(amt);
      if (original==null) throw new Error(`Не распознана сумма строки на странице ${page.pageNumber}: ${line.text}`);
      const fakeAbs = 100 + Math.floor(rnd()*2499000); // 1.00–24,999.99 KZT
      const signed = original<0 ? -fakeAbs : fakeAbs;
      const fakeText=money(signed);
      replaceCell(amt,fakeText);
      const typeText=norm(type.text);
      const description = /перевод/.test(typeText) ? pick(fakePeople) : pick(fakeDescriptions);
      replaceCell(desc,description);
      tx.push({page:page.pageNumber, direction:signed<0?'Debit':'Credit', minor:Math.abs(signed), type:type.text, description});
      continue;
    }
    if (active && c.length===1 && c[0].x>(columns.amount+columns.type)/2 && c[0].x<700) {
      // Keep the original continuation line and its position, but remove its real text.
      replaceCell(c[0], pick(['детали операции','примечание','дополнение']));
    }
  }
}
if (!tx.length) throw new Error('Операции не найдены. Файл не изменён.');

// Fake account-holder, account/card identifiers and statement reference.
for (const page of pages) for (const item of page.items) {
  if (/KZ\d{2}[A-Z0-9]{10,}/.test(item.str ?? '')) item.str='KZ12000TEST0000000000';
  if (/\*\d{4}/.test(item.str ?? '')) item.str='*0000';
  if (/№\s*\d{6,}/.test(item.str ?? '')) item.str=String(item.str).replace(/№\s*\d{6,}/,'№0000000000');
}

// Use the card/account fields as structural anchors for this replacement.
for (const page of pages) {
  for (const line of makeLines(page)) {
    if (!/номер карты:|номер счета:/i.test(norm(line.text))) continue;
    const nameCells = line.cells.filter(cell => cell.x < 300);
    for (let i=0; i<nameCells.length; i++) {
      replaceCell(nameCells[i], i===0 ? 'Тестовый Клиент' : '');
    }
  }
}

// Recalculate balance and summary figures.
// Opening balance is synthetic; closing = opening + credits - debits.
const credit = tx.filter(t=>t.direction==='Credit').reduce((s,t)=>s+t.minor,0);
const debit = tx.filter(t=>t.direction==='Debit').reduce((s,t)=>s+t.minor,0);
const syntheticOpening = Math.max(500_000, debit - credit + 500_000) + Math.floor(rnd()*500_000);
const syntheticClosing = syntheticOpening + credit - debit;
const fmtAbs = n => `${Math.floor(Math.abs(n)/100).toLocaleString('ru-RU').replace(/\u00a0/g,' ')},${String(Math.abs(n)%100).padStart(2,'0')} ₸`;
const summaryMap = new Map([
  ['пополнения', tx.filter(t=>t.direction==='Credit' && /пополнен/.test(norm(t.type))).reduce((s,t)=>s+t.minor,0)],
  ['поступления со своих счетов', tx.filter(t=>t.direction==='Credit' && /свой/.test(norm(t.type))).reduce((s,t)=>s+t.minor,0)],
  ['зачисления кредитов', tx.filter(t=>t.direction==='Credit' && /кредит/.test(norm(t.type))).reduce((s,t)=>s+t.minor,0)],
  ['переводы', tx.filter(t=>t.direction==='Debit' && /перевод/.test(norm(t.type)) && !/свой/.test(norm(t.type))).reduce((s,t)=>s+t.minor,0)],
  ['переводы на свои счета', tx.filter(t=>t.direction==='Debit' && /перевод/.test(norm(t.type)) && /свой/.test(norm(t.type))).reduce((s,t)=>s+t.minor,0)],
  ['покупки', tx.filter(t=>t.direction==='Debit' && /покуп/.test(norm(t.type))).reduce((s,t)=>s+t.minor,0)],
  ['снятия', tx.filter(t=>/сняти/.test(norm(t.type))).reduce((s,t)=>s+(t.direction==='Credit'?t.minor:-t.minor),0)],
]);
const firstTablePage = pages.find(p=>makeLines(p).some(l=>l.text.includes('Детали')));
const allStatementText = pages.map(p=>p.items.map(x=>x.str||'').join(' ')).join(' ');
const periodStart = allStatementText.match(/за период с (\d{2}\.\d{2}\.\d{2})/i)?.[1];

// The balance certificate is on a different page from the transaction table.
// Its values include currency-prefixed cells (₸ / $ / €), so matching only a
// bare numeric cell misses the whole block. Replace the following value row.
for (const page of pages) {
  const lines = makeLines(page);
  for (let i=0; i<lines.length; i++) {
    if (!/сумма на счете/.test(norm(lines[i].text))) continue;
    const valueLine = lines.slice(i+1, i+4).find(l=>l.cells.some(isBalanceAmountCell));
    if (!valueLine) throw new Error('Не удалось найти значения блока «Сумма на счете». Файл не изменён.');
    const cells = valueLine.cells.filter(isBalanceAmountCell);
    if (!cells.some(c=>balanceCurrency(c)==='₸')) throw new Error('В блоке «Сумма на счете» отсутствует сумма в тенге. Файл не изменён.');
    for (const cell of cells) {
      const currency = balanceCurrency(cell);
      replaceBalanceCell(cell, balanceAmountForCurrency(syntheticClosing, currency));
    }
  }
}

// Replace every amount in the «Доступно на» balance rows, including the
// separate salary-balance amount positioned to the right of the main amount.
for (const page of pages) {
  for (const line of makeLines(page)) {
    if (!norm(line.cells[0]?.text ?? '').startsWith('доступно на')) continue;
    const date = line.text.match(/Доступно на\s+(\d{2}\.\d{2}\.\d{2})/i)?.[1];
    const mainCell = line.cells.filter(c=>c.x<320 && isBalanceAmountCell(c)).at(-1);
    if (!mainCell) throw new Error('Не удалось найти основную сумму в блоке «Доступно на». Файл не изменён.');
    const mainValue = date && date===periodStart ? syntheticOpening : syntheticClosing;
    for (const cell of line.cells.filter(isBalanceAmountCell)) {
      const currency = balanceCurrency(cell);
      const value = cell===mainCell
        ? balanceAmountForCurrency(mainValue, currency)
        : balanceAmountForCurrency(Math.max(1, Math.floor(rnd()*Math.max(2, syntheticClosing))), currency);
      replaceBalanceCell(cell, value);
    }
  }
}

for (const line of makeLines(firstTablePage)) {
  const label=norm(line.cells[0]?.text ?? '');
  const left=line.cells.filter(c=>c.x<320);
  const target=left.at(-1);
  if (!target) continue;
  for (const [key,value] of summaryMap) {
    if (label.startsWith(key)) {
      const debitCategory = ['переводы','переводы на свои счета','покупки'].includes(key);
      replaceCell(target, `${debitCategory?'-':'+'} ${fmtAbs(value)}`);
    }
  }
}
await fs.mkdir(path.dirname(path.resolve(output)),{recursive:true});
await fs.writeFile(output, JSON.stringify(pages,null,2)+'\n','utf8');
const report = {
  input: path.basename(input), output: path.basename(output), pages: pages.length,
  transactionCount: tx.length, creditTotalMinor: credit, debitTotalMinor: debit,
  openingBalanceMinor: syntheticOpening, closingBalanceMinor: syntheticClosing,
  preserved: ['page count','text-item count','item coordinates','column positions','line wrapping','page/table breaks'],
  note: 'Output is positioned-text JSON, not a replacement PDF. Review visually before using as a public fixture.'
};
await fs.writeFile(output.replace(/\.json$/i,'')+'.report.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));

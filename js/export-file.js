// QUEUE-20 (W72): файлы для скачивания. CSV и Excel собираются в браузере, без библиотек и без сети.
// Таблица: { columns: [{ title, kind: 'text' | 'date' | 'money', width }], rows: [[…]] }.
// date — «ГГГГ-ММ-ДД», money — целое число тиын; null и '' — пустая ячейка.

const encoder = new TextEncoder();
const isBlank = (value) => value === null || value === undefined || value === '';
/** Тиыны -> «-1250.50» без дробной арифметики. */
const decimal = (minor, point) => `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}${point}${String(Math.abs(minor) % 100).padStart(2, '0')}`;

// ---------- CSV ----------

/** Описание приходит из чужого файла: «=…» в ячейке Excel выполнил бы как формулу, поэтому впереди ставится апостроф. */
const safeText = (value) => (/^\s*[=+\-@]/.test(value) || /^[\t\r\n]/.test(value) ? `'${value}` : value);

/** Разделитель «;», запятая в дробях и метка UTF-8: так файл сразу открывается в русском Excel. */
export function toCsv({ columns, rows }) {
  const quote = (value) => (/[";\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  const cellText = (value, kind) => {
    if (isBlank(value)) return '';
    if (kind === 'money') return decimal(value, ',');
    if (kind === 'date') return String(value).split('-').reverse().join('.');
    return quote(safeText(String(value)));
  };
  const lines = [columns.map(({ title }) => quote(title)), ...rows.map((row) => row.map((value, index) => cellText(value, columns[index].kind)))];
  return `﻿${lines.map((line) => line.join(';')).join('\r\n')}\r\n`;
}

// ---------- Excel ----------

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Архив без сжатия: xlsx — это обычный zip с несколькими XML. */
function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  const record = (size, fields) => {
    const view = new DataView(new ArrayBuffer(size));
    for (const [at, bytes, value] of fields) if (bytes === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
    return new Uint8Array(view.buffer);
  };
  const UTF8_NAMES = 0x0800;
  const DAY_1980 = 0x0021; // дата в архиве не нужна, но не может быть нулевой
  for (const [name, text] of files) {
    const title = encoder.encode(name);
    const data = encoder.encode(text);
    const crc = crc32(data);
    const local = record(30, [[0, 4, 0x04034b50], [4, 2, 20], [6, 2, UTF8_NAMES], [12, 2, DAY_1980], [14, 4, crc], [18, 4, data.length], [22, 4, data.length], [26, 2, title.length]]);
    directory.push(record(46, [[0, 4, 0x02014b50], [4, 2, 20], [6, 2, 20], [8, 2, UTF8_NAMES], [14, 2, DAY_1980], [16, 4, crc], [20, 4, data.length], [24, 4, data.length], [28, 2, title.length], [42, 4, offset]]), title);
    parts.push(local, title, data);
    offset += local.length + title.length + data.length;
  }
  const size = directory.reduce((sum, part) => sum + part.length, 0);
  const end = record(22, [[0, 4, 0x06054b50], [8, 2, files.length], [10, 2, files.length], [12, 4, size], [16, 4, offset]]);
  const result = new Uint8Array(offset + size + end.length);
  let at = 0;
  for (const part of [...parts, ...directory, end]) { result.set(part, at); at += part.length; }
  return result;
}

/** Управляющих знаков и одиночных половинок эмодзи в XML быть не может: с ними Excel не откроет файл. */
const xml = (value) => String(value)
  .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�')
  .replace(/[^\t\n\r -�]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const letter = (index) => String.fromCharCode(65 + index);
const serialDay = (day) => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000);
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const STYLE = { head: 1, date: 2, money: 3 };
const CELL_LIMIT = 32_767; // больше знаков в ячейку Excel не помещается

const STYLES = `${HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd\\.mm\\.yyyy"/></numFmts>`
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
  + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

/** Один лист: суммы — числа, даты — даты, шапка закреплена и с фильтром. */
export function toXlsx({ columns, rows }, sheetName = 'Операции') {
  const textCell = (ref, value, style = '') => `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xml(String(value).slice(0, CELL_LIMIT))}</t></is></c>`;
  const cellXml = (value, kind, ref) => {
    if (isBlank(value)) return '';
    if (kind === 'money') return `<c r="${ref}" s="${STYLE.money}"><v>${decimal(value, '.')}</v></c>`;
    if (kind === 'date') return `<c r="${ref}" s="${STYLE.date}"><v>${serialDay(value)}</v></c>`;
    return textCell(ref, value);
  };
  const body = [
    `<row r="1">${columns.map(({ title }, index) => textCell(`${letter(index)}1`, title, ` s="${STYLE.head}"`)).join('')}</row>`,
    ...rows.map((row, line) => `<row r="${line + 2}">${row.map((value, index) => cellXml(value, columns[index].kind, `${letter(index)}${line + 2}`)).join('')}</row>`),
  ].join('');
  const widths = columns.map(({ width = 14 }, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('');
  const type = (path, name) => `<Override PartName="${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${name}+xml"/>`;
  const relation = (id, name, target) => `<Relationship Id="${id}" Type="${RELATIONS}/${name}" Target="${target}"/>`;
  const relations = (...list) => `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${list.join('')}</Relationships>`;
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${type('/xl/workbook.xml', 'sheet.main')}${type('/xl/worksheets/sheet1.xml', 'worksheet')}${type('/xl/styles.xml', 'styles')}</Types>`],
    ['_rels/.rels', relations(relation('rId1', 'officeDocument', 'xl/workbook.xml'))],
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONS}"><sheets><sheet name="${xml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', relations(relation('rId1', 'worksheet', 'worksheets/sheet1.xml'), relation('rId2', 'styles', 'styles.xml'))],
    ['xl/styles.xml', STYLES],
    ['xl/worksheets/sheet1.xml', `${HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:${letter(columns.length - 1)}${rows.length + 1}"/></worksheet>`],
  ]);
}

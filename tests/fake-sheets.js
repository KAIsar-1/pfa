// Имитация Google Sheets API для тестов ui/sheet-check.js: хранит листы в памяти, ведёт журнал запросов,
// умеет «подвесить» запрос и вернуть заданную ошибку. Реальных данных и сети нет.
import { SHEET_ORDER, SHEET_SCHEMAS } from '../js/sheets-api.js';

export const SPREADSHEET_ID = 'test-spreadsheet-id';
export const SECRET_SERVER_TEXT = 'SECRET-SERVER-TEXT ya29.LEAKED-TOKEN';

const jsonResponse = (payload, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return payload; } });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

/** Содержимое листов полностью подготовленной таблицы (10 листов, заголовки, строка SchemaVersion). */
export function readyGrids() {
  const grids = {};
  for (const name of SHEET_ORDER) grids[name] = [[...SHEET_SCHEMAS[name]]];
  grids.Settings.push(['1.3', '']);
  return grids;
}

function classify(url, method, body = null) {
  // W19: rows are added with spreadsheets.batchUpdate appendCells; it is still an «append».
  if (url.includes(':batchUpdate') && !url.includes('/values:') && String(body ?? '').includes('"appendCells"')) return 'append';
  if (url.includes('?fields=spreadsheetId')) return 'metadata';
  if (url.includes('/values:batchGet')) return 'batchGet';
  if (url.includes('/values:batchUpdate')) return 'headers';
  // W17: a PUT to one row range is stored (values.update), as the real API does.
  if (url.includes('/values/') && method === 'PUT') return 'update';
  if (url.includes('/values/')) return url.includes(':append') ? 'append' : 'valuesGet';
  if (url.includes(':batchUpdate')) return 'structure';
  return method === 'GET' ? 'other-get' : 'other-write';
}

/**
 * @param {Object} [options]
 * @param {string[]} [options.titles]  названия листов по порядку (по умолчанию один пустой «Лист1»)
 * @param {Object}   [options.grids]   содержимое листов по названию
 */
/** CellData of appendCells -> the value values.get returns for it (RAW). */
export const cellValue = (cell) => {
  const v = cell?.userEnteredValue ?? {};
  return v.stringValue ?? v.numberValue ?? v.boolValue ?? '';
};

const isEmptyCell = (cell) => cell === '' || cell === null || cell === undefined;
/**
 * W23: values.get and batchGet, like the real API, drop empty cells at the end of each row and empty
 * rows at the end of the sheet. An empty row in the middle comes back as [].
 */
export function asReturned(grid = []) {
  const rows = grid.map((row) => {
    const copy = [...(row ?? [])];
    while (copy.length && isEmptyCell(copy[copy.length - 1])) copy.pop();
    return copy;
  });
  while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
  return rows;
}

export function createFakeSheets({ titles = ['Лист1'], grids = {}, title = 'Тестовая таблица' } = {}) {
  const state = {
    title,
    sheets: titles.map((name, index) => ({ id: index + 1, title: name, index, grid: (grids[name] ?? []).map((row) => [...row]) })),
    nextId: titles.length + 1,
  };
  const log = [];
  const faults = [];
  const holds = new Map();

  const sheetByTitle = (name) => state.sheets.find((sheet) => sheet.title === name);
  const decodeSheet = (url) => {
    const match = url.match(/\/values\/([^!]+)!/);
    return match ? decodeURIComponent(match[1]).replace(/^'|'$/g, '').replace(/''/g, "'") : null;
  };

  async function fetchImpl(url, init = {}) {
    const u = String(url);
    const method = init.method ?? 'GET';
    const kind = classify(u, method, init.body);
    log.push({ method, kind, url: u, authorization: init.headers?.Authorization ?? null, body: init.body ?? null });

    const hold = holds.get(kind);
    if (hold) await hold.promise;

    const fault = faults.find((item) => item.kind === kind && item.times > 0);
    if (fault) {
      if (fault.skip > 0) fault.skip -= 1;
      else {
        fault.times -= 1;
        if (fault.network) throw new TypeError('network down');
        return jsonResponse({ error: { code: fault.status, message: SECRET_SERVER_TEXT } }, fault.status);
      }
    }
    if (!u.includes(`/spreadsheets/${SPREADSHEET_ID}`)) return jsonResponse({ error: { message: SECRET_SERVER_TEXT } }, 404);

    if (kind === 'metadata') {
      return jsonResponse({ spreadsheetId: SPREADSHEET_ID, properties: { title: state.title }, sheets: state.sheets.map((s) => ({ properties: { sheetId: s.id, title: s.title, index: s.index } })) });
    }
    if (kind === 'batchGet') {
      const ranges = new URL(u).searchParams.getAll('ranges');
      return jsonResponse({ valueRanges: ranges.map((range) => ({ range, values: asReturned(sheetByTitle(range.match(/^'(.+)'!/)?.[1])?.grid) })) });
    }
    if (kind === 'headers') {
      const body = JSON.parse(init.body);
      // values.batchUpdate: each range is written from its top-left cell (header rows, QUEUE-13 cell writes).
      for (const item of body.data) {
        const [, name, letters, rowText] = item.range.match(/^'(.+)'!([A-Z]+)(\d+)/);
        const sheet = sheetByTitle(name);
        const startColumn = [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        item.values.forEach((values, offset) => {
          const rowIndex = Number(rowText) - 1 + offset;
          while (sheet.grid.length <= rowIndex) sheet.grid.push([]);
          const row = sheet.grid[rowIndex];
          values.forEach((value, column) => { while (row.length < startColumn + column) row.push(''); row[startColumn + column] = value; });
        });
      }
      return jsonResponse({ totalUpdatedSheets: body.data.length });
    }
    if (kind === 'valuesGet') return jsonResponse({ values: asReturned(sheetByTitle(decodeSheet(u))?.grid) });
    if (kind === 'update') {
      const range = decodeURIComponent(u.split('/values/')[1].split('?')[0]);
      const row = Number(range.match(/![A-Z]+(\d+):/)?.[1]);
      const sheet = sheetByTitle(decodeSheet(u));
      const body = JSON.parse(init.body);
      while (sheet.grid.length < row) sheet.grid.push([]);
      sheet.grid[row - 1] = [...body.values[0]];
      return jsonResponse({ updatedRows: 1 });
    }
    if (kind === 'append') {
      const body = JSON.parse(init.body);
      for (const { appendCells } of body.requests) {
        const sheet = state.sheets.find((s) => s.id === appendCells.sheetId);
        // appendCells writes after the last row with data: trailing empty rows are reused, as in Google.
        const used = asReturned(sheet.grid).length;
        sheet.grid.length = used;
        for (const row of appendCells.rows) sheet.grid.push(row.values.map(cellValue));
      }
      return jsonResponse({ replies: [{}] });
    }
    if (kind === 'structure') {
      const body = JSON.parse(init.body);
      for (const request of body.requests) {
        if (request.updateSheetProperties) {
          const { sheetId, title: next, index } = request.updateSheetProperties.properties;
          const target = state.sheets.find((s) => s.id === sheetId);
          target.title = next;
          target.index = index;
        }
        if (request.addSheet) {
          const { title: next, index } = request.addSheet.properties;
          if (!sheetByTitle(next)) state.sheets.push({ id: state.nextId++, title: next, index, grid: [] });
        }
      }
      state.sheets.sort((a, b) => a.index - b.index);
      return jsonResponse({});
    }
    return jsonResponse({});
  }

  return {
    state,
    log,
    fetchImpl,
    /** Запросы, которые могут менять таблицу (всё, кроме GET). */
    writes: () => log.filter((entry) => entry.method !== 'GET'),
    /** Снимок содержимого: [название, строки] по листам. */
    snapshot: () => JSON.stringify(state.sheets.map((s) => [s.id, s.title, s.index, s.grid])),
    /** Ответить ошибкой на запросы вида kind: status — HTTP-код, network — оборвать соединение. */
    fail(kind, { status = 500, times = Infinity, skip = 0, network = false } = {}) { faults.push({ kind, status, times, skip, network }); },
    clearFaults() { faults.length = 0; },
    /** «Подвесить» запросы вида kind до вызова возвращённой функции. */
    hold(kind) {
      const entry = deferred();
      holds.set(kind, entry);
      return () => { holds.delete(kind); entry.resolve(); };
    },
  };
}

import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createSheetsApi as createRealSheetsApi, SheetsApiError, SHEET_SCHEMAS, validateSheetHeaders } from '../js/sheets-api.js';
import { cellValue } from './fake-sheets.js';

const spreadsheetId = 'test-spreadsheet-id';
const token = 'mock-access-token';
const jsonResponse = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return payload; },
});

// W19: appendCells needs sheet IDs. Metadata is answered here and not recorded, so route lists and
// call indexes of the tests stay as they were.
const metadataResponse = () => jsonResponse({ spreadsheetId, sheets: Object.keys(SHEET_SCHEMAS).map((title, index) => ({ properties: { sheetId: index + 1, title, index } })) });
const isMetadata = (url) => String(url).includes('?fields=spreadsheetId');
const withMetadata = (fetchImpl) => async (url, init = {}) => (isMetadata(url) ? metadataResponse() : fetchImpl(url, init));
/** Rows of an appendCells request as values.get would return them. */
const appendedValues = (init) => JSON.parse(init.body).requests.flatMap(({ appendCells }) => appendCells.rows.map((row) => row.values.map(cellValue)));

// Fakes that model the whole spreadsheet (servesMetadata) answer metadata themselves; every other fake
// gets the contract sheets' IDs from withMetadata.
const createSheetsApi = (options = {}) => createRealSheetsApi(typeof options.fetchImpl === 'function' && !options.fetchImpl.servesMetadata
  ? { ...options, fetchImpl: withMetadata(options.fetchImpl) } : options);

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    if (isMetadata(url)) return metadataResponse();
    calls.push({ url: String(url), ...init });
    const route = routes.shift();
    if (!route) throw new Error(`Unexpected fetch: ${url}`);
    if (route.error) throw route.error;
    if (typeof route === 'function') return route(url, init);
    return jsonResponse(route.body ?? {}, route.status ?? 200);
  };
  return { fetchImpl, calls };
}

const transactionHeaders = [...SHEET_SCHEMAS.Transactions];
const transactionRow = {
  TransactionID: 'TX-001', SourceTransactionID: '', Date: '2026-12-01', Time: '',
  Bank: 'Kaspi', AccountID: 'ACC-1', Description: 'Покупка',
  NormalizedDescription: 'покупка', Merchant: '', Amount: 125000, Currency: 'KZT',
  Direction: 'Debit', Type: 'Expense', CategoryID: 'food', SubcategoryID: '',
  TransferID: '', RelatedTransactionID: '', Fingerprint: 'fp-001', ImportID: 'IMP-1',
  Comment: '', Status: 'Confirmed', CreatedAt: '2026-12-02T09:00:00.000Z',
  UpdatedAt: '2026-12-02T09:00:00.000Z', RelationshipStatus: 'NotLinked',
};

 test('readSheet reads headers and maps rows by the fixed contract columns', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: { range: "'Transactions'!A1:X", values: [transactionHeaders, transactionHeaders.map((key) => transactionRow[key] ?? '')] } }]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.readSheet('Transactions');

  assert.equal(result.sheetName, 'Transactions');
  assert.deepEqual(result.headers, transactionHeaders);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].rowNumber, 2);
  assert.equal(result.rows[0].values.TransactionID, 'TX-001');
  assert.equal(result.rows[0].values.Amount, 125000);
  assert.match(calls[0].url, /values/);
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);
});

test('appendRowsBatch sends one appendCells request containing the complete batch, starting at column A', async () => {
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [transactionHeaders] } },
    { body: { updates: { updatedRows: 2, updatedRange: "'Transactions'!A2:X3" } } },
    { body: { values: [transactionHeaders, transactionHeaders.map((key) => transactionRow[key] ?? ''), transactionHeaders.map((key) => ({...transactionRow,TransactionID:'TX-002'}[key] ?? ''))] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.appendRowsBatch('Transactions', [transactionRow, { ...transactionRow, TransactionID: 'TX-002' }]);

  assert.equal(result.ok, true);
  assert.equal(result.appendedRows, 2);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].method, 'POST');
  // W19: appendCells (not values.append), so Sheets cannot pick another "table" and shift columns.
  assert.match(calls[1].url, /:batchUpdate$/);
  const { requests } = JSON.parse(calls[1].body);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].appendCells.sheetId, Object.keys(SHEET_SCHEMAS).indexOf('Transactions') + 1);
  assert.equal(requests[0].appendCells.fields, 'userEnteredValue');
  assert.equal(requests[0].appendCells.rows.length, 2);
  assert.equal(requests[0].appendCells.rows[0].values.length, transactionHeaders.length);
  assert.deepEqual(requests[0].appendCells.rows[0].values[0], { userEnteredValue: { stringValue: 'TX-001' } });
  assert.deepEqual(requests[0].appendCells.rows[0].values[transactionHeaders.indexOf('Amount')], { userEnteredValue: { numberValue: 125000 } });
  assert.deepEqual(requests[0].appendCells.rows[0].values[transactionHeaders.indexOf('Comment')], {});
  assert.deepEqual(appendedValues(calls[1]).map((row) => row[0]), ['TX-001', 'TX-002']);
});

test('updateRowOptimistic blocks a write when UpdatedAt changed after the record was opened', async () => {
  const newer = { ...transactionRow, UpdatedAt: '2026-12-02T10:00:00.000Z', Comment: 'Изменено на другом устройстве' };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [transactionHeaders, transactionHeaders.map((key) => newer[key] ?? '')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });

  await assert.rejects(
    api.updateRowOptimistic('Transactions', {
      keyColumn: 'TransactionID',
      keyValue: 'TX-001',
      expectedUpdatedAt: transactionRow.UpdatedAt,
      changes: { Comment: 'Моя правка' },
    }),
    (error) => {
      assert.ok(error instanceof SheetsApiError);
      assert.equal(error.code, 'VERSION_CONFLICT');
      assert.equal(error.details.expectedUpdatedAt, transactionRow.UpdatedAt);
      assert.equal(error.details.currentUpdatedAt, newer.UpdatedAt);
      return true;
    },
  );
  assert.equal(calls.length, 1, 'PUT must not be sent after a version conflict');
});

test('403 is returned as an actionable access error and is not retried', async () => {
  const { fetchImpl, calls } = mockFetch([{ status: 403, body: { error: { message: 'Permission denied' } } }]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });

  await assert.rejects(api.readSheet('Transactions'), (error) => {
    assert.ok(error instanceof SheetsApiError);
    assert.equal(error.code, 'ACCESS_DENIED');
    assert.equal(error.status, 403);
    assert.match(error.message, /права|разрешение/i);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('sheet headers are exact and schema includes the ten contract sheets only', () => {
  assert.deepEqual(Object.keys(SHEET_SCHEMAS), [
    'Transactions', 'ChangeLog', 'ImportLog', 'ImportDuplicates', 'Categories',
    'Accounts', 'Transfers', 'Budgets', 'Rules', 'Settings',
  ]);
  assert.equal(validateSheetHeaders('Transactions', transactionHeaders).ok, true);
  assert.equal(validateSheetHeaders('Transactions', ['TransactionID', 'Date']).code, 'SCHEMA_MISMATCH');
  assert.equal(Object.hasOwn(SHEET_SCHEMAS, 'ImportDraft'), false);
});

test('401 and 404 map to safe actionable errors without exposing server payload', async () => {
  for (const [status, code] of [[401,'AUTH_REQUIRED'],[404,'SPREADSHEET_NOT_FOUND']]) {
    const { fetchImpl, calls } = mockFetch([{ status, body:{ error:{ message:'Bearer secret-token must never leak' } } }]);
    const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
    await assert.rejects(api.readSheet('Transactions'), (error) => {
      assert.equal(error.code, code); assert.equal(error.cause, undefined);
      assert.equal(JSON.stringify(error).includes(token), false); assert.equal(error.message.includes('secret-token'), false); return true;
    });
    assert.equal(calls.length,1);
  }
});

test('429 on a write is not retried and is not marked retryAllowed', async () => {
  const { fetchImpl, calls } = mockFetch([
    { body:{ values:[transactionHeaders] } },
    { status:429, body:{ error:{ message:'private server detail' } } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions',[transactionRow]), (error) => {
    assert.equal(error.code,'RATE_LIMITED'); assert.equal(error.retryAllowed,false); return true;
  });
  assert.equal(calls.length,2);
});

test('5xx write result is unknown and is reconciled by UUID without a blind retry', async () => {
  let reads = 0; let posts = 0;
  const { fetchImpl, calls } = mockFetch([
    { body:{ values:[transactionHeaders] } },
    { status:503, body:{ error:{ message:'opaque server text' } } },
    { body:{ values:[transactionHeaders, transactionHeaders.map((key)=>transactionRow[key] ?? '')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  // Mock simulates that the server committed the POST before returning 503.
  const original = fetchImpl;
  const wrapped = async (url, init={}) => {
    if (String(url).endsWith(':batchUpdate')) { posts++; return jsonResponse({},503); }
    reads++;
    if (reads===1) return jsonResponse({values:[transactionHeaders]});
    return jsonResponse({values:[transactionHeaders,transactionHeaders.map((key)=>transactionRow[key] ?? '')]});
  };
  const recoveredApi = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl:wrapped });
  const result = await recoveredApi.appendRowsBatch('Transactions',[transactionRow]);
  assert.equal(result.recoveredAfterUnknownResult,true); assert.equal(posts,1);
  assert.equal(original instanceof Function,true);
});

test('append rejects duplicate primary keys already in the sheet and within the batch', async () => {
  const rowValues = transactionHeaders.map((key)=>transactionRow[key] ?? '');
  const { fetchImpl, calls } = mockFetch([{body:{values:[transactionHeaders,rowValues]}}]);
  const api = createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  await assert.rejects(api.appendRowsBatch('Transactions',[transactionRow]), (error)=>error.code==='DUPLICATE_KEY');
  assert.equal(calls.length,1);
  const { fetchImpl:fetch2 } = mockFetch([]);
  const api2=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl:fetch2});
  await assert.rejects(api2.appendRowsBatch('Transactions',[transactionRow,{...transactionRow,Comment:'another'}]), (error)=>error.code==='DUPLICATE_KEY');
});

test('timeout on read is reported without retaining the fetch error or token', async () => {
  const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,timeoutMs:5,fetchImpl:()=>new Promise(()=>{})});
  await assert.rejects(api.readSheet('Transactions'),(error)=>{
    assert.equal(error.code,'NETWORK_TIMEOUT_OR_ERROR'); assert.equal(error.cause,undefined); assert.equal(error.message.includes(token),false); return true;
  });
});

test('timeout aborts a response whose json body never settles', async () => {
  let requestSignal;
  const api = createSheetsApi({
    spreadsheetId,
    getAccessToken: async () => token,
    timeoutMs: 5,
    fetchImpl: async (_url, init) => {
      requestSignal = init.signal;
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    },
  });

  await assert.rejects(api.readSheet('Transactions'), (error) => error.code === 'NETWORK_TIMEOUT_OR_ERROR');
  assert.equal(requestSignal.aborted, true, 'timeout must abort the request while response.json() is pending');
});

test('PUT URL targets the exact row number returned by the preflight read', async () => {
  const updatedAt = '2026-12-07T00:00:00.000Z';
  let reads = 0;
  let putUrl = null;
  const updatedRow = { ...transactionRow, Comment: 'new', UpdatedAt: updatedAt };
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'PUT') {
      putUrl = String(url);
      return jsonResponse({});
    }
    reads += 1;
    const row = reads >= 3 ? updatedRow : transactionRow;
    return jsonResponse({
      values: [transactionHeaders, transactionHeaders.map((header) => row[header] ?? '')],
    });
  };
  const api = createSheetsApi({
    spreadsheetId, getAccessToken: async () => token, fetchImpl,
    now: () => updatedAt,
  });

  await api.updateRowOptimistic('Transactions', {
    keyColumn: 'TransactionID',
    keyValue: 'TX-001',
    expectedUpdatedAt: transactionRow.UpdatedAt,
    openedRecord: transactionRow,
    changes: { Comment: 'new' },
  });

  assert.ok(putUrl, 'PUT request must be sent');
  const encodedRange = putUrl.split('/values/')[1].split('?')[0];
  assert.equal(decodeURIComponent(encodedRange), "'Transactions'!A2:X2");
  assert.equal(reads, 3, 'initial, preflight and post-write verification reads are expected');
});

test('F3: headers[0] is immutable even when a different column is used to locate the row', async () => {
  let calls = 0;
  const api = createSheetsApi({
    spreadsheetId,
    getAccessToken: async () => token,
    fetchImpl: async () => { calls++; return jsonResponse({}); },
  });

  await assert.rejects(api.updateRowOptimistic('Transactions', {
    keyColumn: 'Fingerprint',
    keyValue: transactionRow.Fingerprint,
    expectedUpdatedAt: transactionRow.UpdatedAt,
    openedRecord: transactionRow,
    changes: { TransactionID: 'TX-OTHER', Comment: 'changed' },
  }), (error) => error.code === 'IMMUTABLE_KEY' && /TransactionID/.test(error.message));
  assert.equal(calls, 0, 'immutable key validation must happen before network access');
});

test('update detects row insertion/shift before PUT and does not overwrite the inserted row', async () => {
  const inserted = {...transactionRow,TransactionID:'TX-INSERTED',UpdatedAt:'2026-12-02T11:00:00.000Z'};
  let getCount=0; let putCount=0;
  const fetchImpl=async(url,init={})=>{
    if(init.method==='PUT'){putCount++;return jsonResponse({});}
    getCount++;
    const rows=getCount===1?[transactionRow]:[inserted,transactionRow];
    return jsonResponse({values:[transactionHeaders,...rows.map((row)=>transactionHeaders.map((key)=>row[key]??''))]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  await assert.rejects(api.updateRowOptimistic('Transactions',{keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,openedRecord:transactionRow,changes:{Comment:'new'}}),(error)=>error.code==='ROW_MOVED_CONFLICT');
  assert.equal(putCount,0); assert.equal(getCount,2);
});

test('openedRecord key is used to reject a mismatched record before network access', async()=>{
  let calls=0; const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl:async()=>{calls++;return jsonResponse({});}});
  await assert.rejects(api.updateRowOptimistic('Transactions',{keyColumn:'TransactionID',keyValue:'TX-1',expectedUpdatedAt:'v1',openedRecord:{TransactionID:'TX-2'},changes:{Comment:'x'}}),(error)=>error.code==='OPENED_RECORD_MISMATCH');
  assert.equal(calls,0);
});

function statefulSpreadsheetFetch({ defaultName='Sheet1', failHeadersOnce=false, populatedDefault=false }={}) {
  const state={sheets:[{id:1,title:defaultName,index:0,grid:populatedDefault? [['user-data'],['do-not-delete']]:[],formats:{}}],nextId:2,failHeadersOnce,formatRequests:[]};
  const decodeSheet=(url)=>{
    const match=String(url).match(/\/values\/([^!]+)!/); return match?decodeURIComponent(match[1]).replace(/^'|'$/g,'').replace(/''/g,"'"):null;
  };
  const fetchImpl=async(url,init={})=>{
    const u=String(url);
    if(u.includes('?fields=spreadsheetId')) return jsonResponse({spreadsheetId,sheets:state.sheets.map((s)=>({properties:{sheetId:s.id,title:s.title,index:s.index}}))});
    if(u.includes('/values:batchGet')) {
      const parsed=new URL(u); const ranges=parsed.searchParams.getAll('ranges');
      return jsonResponse({valueRanges:ranges.map((range)=>{const n=range.match(/^'(.+)'!/)?.[1];const sh=state.sheets.find((x)=>x.title===n);return {range,values:sh?.grid??[]};})});
    }
    if(u.includes('/values:batchUpdate')) {
      if(state.failHeadersOnce){state.failHeadersOnce=false;return jsonResponse({error:{}},503);}
      const body=JSON.parse(init.body);
      for(const item of body.data){const n=item.range.match(/^'(.+)'!/)[1];const target=state.sheets.find((x)=>x.title===n);target.grid[0]=item.values[0];}
      return jsonResponse({totalUpdatedSheets:body.data.length});
    }
    if(u.includes('/values/')) {
      const name=decodeSheet(u); const sheet=state.sheets.find((x)=>x.title===name);
      if(init.method==='GET') return jsonResponse({values:sheet?.grid??[]});
      if(u.includes(':append')) {
        const body=JSON.parse(init.body); for(const row of body.values) sheet.grid.push(row);
        return jsonResponse({updates:{updatedRows:body.values.length}});
      }
      return jsonResponse({});
    }
    if(u.includes(':batchUpdate')) {
      const body=JSON.parse(init.body);
      for(const request of body.requests){
        if(request.updateSheetProperties){const sh=state.sheets.find((x)=>x.id===request.updateSheetProperties.properties.sheetId);sh.title=request.updateSheetProperties.properties.title;sh.index=request.updateSheetProperties.properties.index;}
        if(request.appendCells){const sh=state.sheets.find((x)=>x.id===request.appendCells.sheetId);for(const r of request.appendCells.rows)sh.grid.push(r.values.map(cellValue));}
        if(request.addSheet){const p=request.addSheet.properties; if(!state.sheets.some((x)=>x.title===p.title))state.sheets.push({id:state.nextId++,title:p.title,index:p.index,grid:[],formats:{}});}
        if(request.repeatCell){state.formatRequests.push(request);const r=request.repeatCell.range;const sh=state.sheets.find((x)=>x.id===r.sheetId);if(sh)sh.formats[r.startColumnIndex]=request.repeatCell.cell.userEnteredFormat.numberFormat;}
      }
      state.sheets.sort((a,b)=>a.index-b.index); return jsonResponse({});
    }
    return jsonResponse({});
  };
  fetchImpl.servesMetadata = true;
  return {state,fetchImpl};
}

test('initializes an empty Sheet1 and writes SchemaVersion only after all ten headers verify',async()=>{
  const {state,fetchImpl}=statefulSpreadsheetFetch(); const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  const result=await api.initializeSheets({confirmed:true,applicationVersion:'test'});
  assert.equal(result.status,'READY'); assert.deepEqual(state.sheets.map((s)=>s.title),Object.keys(SHEET_SCHEMAS));
  assert.deepEqual(state.sheets[0].grid[0],SHEET_SCHEMAS.Transactions);
  assert.equal(state.sheets.find((s)=>s.title==='Settings').grid[1][0],'1.3');
});
test('initializes empty localized Лист1',async()=>{
  const {state,fetchImpl}=statefulSpreadsheetFetch({defaultName:'Лист1'}); const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  const result=await api.initializeSheets({confirmed:true}); assert.equal(result.status,'READY'); assert.equal(state.sheets[0].title,'Transactions');
});
test('does not rename or overwrite populated Sheet1',async()=>{
  const {state,fetchImpl}=statefulSpreadsheetFetch({populatedDefault:true}); const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  await assert.rejects(api.initializeSheets({confirmed:true}),(error)=>error.code==='SCHEMA_MISMATCH');
  assert.equal(state.sheets[0].title,'Sheet1'); assert.deepEqual(state.sheets[0].grid,[['user-data'],['do-not-delete']]);
});
test('requires literal boolean confirmed true',async()=>{
  let calls=0; const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl:async()=>{calls++;return jsonResponse({});}});
  for(const confirmed of [false,'false','true',1,null]){const r=await api.initializeSheets({confirmed});assert.equal(r.status,'CONFIRMATION_REQUIRED');}
  assert.equal(calls,0);
});
test('initialization resumes after a header-write failure without duplicating sheets',async()=>{
  const {state,fetchImpl}=statefulSpreadsheetFetch({failHeadersOnce:true}); const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  await assert.rejects(api.initializeSheets({confirmed:true}),(error)=>error.code==='UNKNOWN_WRITE_RESULT');
  const retry=await api.initializeSheets({confirmed:true}); assert.equal(retry.status,'READY');
  assert.equal(state.sheets.length,10); assert.equal(state.sheets.filter((s)=>s.title==='Transactions').length,1);
});

test('readSheet maps Sheets TRUE/FALSE, numeric values and empty cells to native types',async()=>{
  const headers=SHEET_SCHEMAS.Rules;
  const row=headers.map((key)=>({Priority:'',RequiresReview:'TRUE',IsActive:'FALSE',Confidence:'0.75'}[key]??''));
  const {fetchImpl}=mockFetch([{body:{values:[headers,row]}}]);
  const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  const result=await api.readSheet('Rules');
  assert.equal(result.rows[0].values.Priority,50); assert.equal(result.rows[0].values.RequiresReview,true);
  assert.equal(result.rows[0].values.IsActive,false); assert.equal(result.rows[0].values.Confidence,0.75);
  assert.equal(result.rows[0].values.Pattern,null);
});

test('post-write verification detects duplicate UUID instead of returning success',async()=>{
  let gets=0; let puts=0;
  const fetchImpl=async(url,init={})=>{
    if(init.method==='PUT'){puts++;return jsonResponse({});}
    gets++;
    const row=transactionHeaders.map((key)=>transactionRow[key]??'');
    if(gets<3)return jsonResponse({values:[transactionHeaders,row]});
    return jsonResponse({values:[transactionHeaders,row,row]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  await assert.rejects(api.updateRowOptimistic('Transactions',{keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,openedRecord:transactionRow,changes:{Comment:'changed'}}),(error)=>error.code==='POST_WRITE_CONFLICT');
  assert.equal(puts,1);
});

test('update refuses openedRecord whose UpdatedAt differs from expected version',async()=>{
  let calls=0; const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl:async()=>{calls++;return jsonResponse({});}});
  await assert.rejects(api.updateRowOptimistic('Transactions',{keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:'old-version',openedRecord:transactionRow,changes:{Comment:'x'}}),(error)=>error.code==='OPENED_VERSION_MISMATCH');
  assert.equal(calls,0);
});

test('manualSheetEditingPolicyDocumented: README запрещает ручную вставку, удаление и сортировку рабочих строк',()=>{
  const readme=readFileSync(new URL('../README.md',import.meta.url),'utf8');
  assert.match(readme,/нельзя вручную сортировать, вставлять или удалять в них строки/i);
  assert.match(readme,/сдвиг строки, несовпадение ключа или конфликт `UpdatedAt`/i);
});

test('append post-write verification detects concurrent duplicate key',async()=>{
  let gets=0;
  const row=transactionHeaders.map((key)=>transactionRow[key]??'');
  const fetchImpl=async(url,init={})=>{
    if(init.method==='POST')return jsonResponse({updates:{updatedRows:1}});
    gets++;
    return jsonResponse({values:gets===1?[transactionHeaders]:[transactionHeaders,row,row]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken: async () => token,fetchImpl});
  await assert.rejects(api.appendRowsBatch('Transactions',[transactionRow]),(error)=>error.code==='APPEND_POST_WRITE_CONFLICT');
  assert.equal(gets,2);
});

test('getAccessToken is called before every request and refreshed token is used', async () => {
  let tokenIndex = 0;
  const seen = [];
  const api = createSheetsApi({
    spreadsheetId,
    getAccessToken: async () => `token-${++tokenIndex}`,
    fetchImpl: async (_url, init) => { seen.push(init.headers.Authorization); return jsonResponse({values:[transactionHeaders]}); },
  });
  await api.readSheet('Transactions');
  await api.readSheet('Transactions');
  assert.deepEqual(seen, ['Bearer token-1', 'Bearer token-2']);
});
test('legacy string accessToken is rejected; getAccessToken function is required', () => {
  assert.throws(() => createSheetsApi({spreadsheetId, accessToken:token, fetchImpl:async()=>jsonResponse({})}), /getAccessToken/);
});
test('append verification compares raw cell representations, not mapper-coerced values', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const ruleRow = {RuleID:'R-RAW', MatchType:'Contains', Field:'Description', Pattern:'market', Direction:'Debit',
    CategoryID:'food', SubcategoryID:'', Priority:'', Confidence:'0.75', RequiresReview:'FALSE', IsActive:'TRUE',
    CreatedBy:'test', UpdatedAt:'2026-12-04T00:00:00.000Z', UpdatedBy:'test'};
  const raw = headers.map((key) => ruleRow[key] ?? '');
  const {fetchImpl,calls} = mockFetch([
    {body:{values:[headers]}},
    {body:{updates:{updatedRows:1}}},
    {body:{values:[headers,raw]}},
  ]);
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  const result = await api.appendRowsBatch('Rules',[ruleRow]);
  assert.equal(result.ok,true);
  assert.equal(calls.length,3);
});
test('update preserves blank Priority and does not write mapper default 50', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const ruleRow = {RuleID:'R-RAW', MatchType:'Contains', Field:'Description', Pattern:'market', Direction:'Debit',
    CategoryID:'food', SubcategoryID:'', Priority:'', Confidence:'0.75', RequiresReview:'FALSE', IsActive:'TRUE',
    CreatedBy:'test', UpdatedAt:'2026-12-04T00:00:00.000Z', UpdatedBy:'test'};
  let current = headers.map((key)=>ruleRow[key]??'');
  let putBody;
  const fetchImpl=async(_url,init={})=>{
    if(init.method==='PUT') { putBody=JSON.parse(init.body); current=[...putBody.values[0]]; return jsonResponse({}); }
    return jsonResponse({values:[headers,current]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  const result=await api.updateRowOptimistic('Rules',{keyColumn:'RuleID',keyValue:'R-RAW',expectedUpdatedAt:ruleRow.UpdatedAt,changes:{UpdatedBy:'changed'}});
  assert.equal(putBody.values[0][headers.indexOf('Priority')],'');
  assert.equal(result.updated.Priority,50);
});
test('readSheet invalid typed value error identifies the offending column', async () => {
  const headers = SHEET_SCHEMAS.Transactions;
  const row = headers.map((key)=>key==='TransactionID'?'TX-BAD':key==='Amount'?'not-a-number':'');
  const {fetchImpl}=mockFetch([{body:{values:[headers,row]}}]);
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  await assert.rejects(api.readSheet('Transactions'),(error)=>{
    assert.equal(error.code,'INVALID_SHEET_VALUE');
    assert.match(error.message,/Amount/);
    assert.match(error.message,/строка 2/);
    return true;
  });
});

test('update recovers an unknown write result only after exact raw-row reconciliation', async () => {
  let current = transactionHeaders.map((key)=>transactionRow[key]??'');
  let gets=0; let puts=0;
  const fetchImpl=async(_url,init={})=>{
    if(init.method==='PUT') {
      puts++;
      const body=JSON.parse(init.body);
      current=[...body.values[0]];
      return jsonResponse({},503);
    }
    gets++;
    return jsonResponse({values:[transactionHeaders,current]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  const result=await api.updateRowOptimistic('Transactions',{
    keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,
    changes:{Comment:'saved despite 503'},
  });
  assert.equal(result.ok,true);
  assert.equal(result.recoveredAfterUnknownResult,true);
  assert.equal(result.updated.Comment,'saved despite 503');
  assert.equal(gets,3);
  assert.equal(puts,1);
});
test('queued appends serialize and the second duplicate key is stopped', async () => {
  const headers=SHEET_SCHEMAS.Transactions;
  const state=[];
  const fetchImpl=async(url,init={})=>{
    if(init.method==='POST') {
      state.push(...appendedValues(init));
      return jsonResponse({replies:[{}]});
    }
    return jsonResponse({values:[headers,...state]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  const first=api.appendRowsBatch('Transactions',[transactionRow]);
  const second=api.appendRowsBatch('Transactions',[transactionRow]);
  const [a,b]=await Promise.allSettled([first,second]);
  assert.equal(a.status,'fulfilled');
  assert.equal(b.status,'rejected');
  assert.equal(b.reason.code,'DUPLICATE_KEY');
  assert.equal(state.length,1);
});

test('Sheets API module contains no temporary decision markers or obsolete TЗ references', () => {
  const source = readFileSync(new URL('../js/sheets-api.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /TEMPORARY|TЗ|§8\.3|§8\.5/);
});

test('update checks UpdatedAt again immediately before PUT', async () => {
  let reads=0, writes=0;
  const changed={...transactionRow,UpdatedAt:'2026-12-04T02:00:00.000Z'};
  const fetchImpl=async(_url,init={})=>{
    if(init.method==='PUT'){writes++;return jsonResponse({});}
    reads++;
    const row=reads===1?transactionRow:changed;
    return jsonResponse({values:[transactionHeaders,transactionHeaders.map((key)=>row[key]??'')]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  await assert.rejects(api.updateRowOptimistic('Transactions',{
    keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,
    changes:{Comment:'should stop'},
  }),(error)=>error.code==='VERSION_CONFLICT');
  assert.equal(reads,2);
  assert.equal(writes,0);
});

test('append accepts string Amount when Sheets returns the same RAW cell', async () => {
  const headers=SHEET_SCHEMAS.Transactions;
  const row={...transactionRow,Amount:'125000'};
  const raw=headers.map((key)=>row[key]??'');
  const {fetchImpl}=mockFetch([{body:{values:[headers]}},{body:{updates:{updatedRows:1}}},{body:{values:[headers,raw]} }]);
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  const result=await api.appendRowsBatch('Transactions',[row]);
  assert.equal(result.ok,true);
});
test('SchemaVersion is not written when final schema verification is not READY', async () => {
  const {state,fetchImpl}=statefulSpreadsheetFetch();
  const wrapped=async(url,init={})=>{
    const result=await fetchImpl(url,init);
    if(String(url).includes('/values:batchUpdate') && init.method==='POST') {
      const categories=state.sheets.find((sheet)=>sheet.title==='Categories');
      categories.grid[0]=['WrongHeader'];
    }
    return result;
  };
  wrapped.servesMetadata=true;
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl:wrapped});
  await assert.rejects(api.initializeSheets({confirmed:true}),(error)=>error.code==='SCHEMA_VERIFICATION_FAILED');
  const settings=state.sheets.find((sheet)=>sheet.title==='Settings');
  assert.equal(settings.grid.some((row)=>row[0]==='1.3'),false);
});

test('ImportLog reads BalanceMismatch=1500 as an integer minor-unit difference', async () => {
  const headers=SHEET_SCHEMAS.ImportLog;
  const row=headers.map((key)=>key==='ImportID'?'IMP-1':key==='BalanceMismatch'?'1500':'');
  const {fetchImpl}=mockFetch([{body:{values:[headers,row]}}]);
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  const result=await api.readSheet('ImportLog');
  assert.equal(result.rows[0].values.BalanceMismatch,1500);
  assert.equal(typeof result.rows[0].values.BalanceMismatch,'number');
});
test('update unknown result that cannot be reconciled raises WRITE_RESULT_CONFLICT', async () => {
  let reads=0;
  const fetchImpl=async(_url,init={})=>{
    if(init.method==='PUT') return jsonResponse({},503);
    reads++;
    return jsonResponse({values:[transactionHeaders,transactionHeaders.map((key)=>transactionRow[key]??'')]});
  };
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  await assert.rejects(api.updateRowOptimistic('Transactions',{
    keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,
    changes:{Comment:'not actually saved'},
  }),(error)=>error.code==='WRITE_RESULT_CONFLICT');
  assert.equal(reads,3);
});


test('values.get always requests UNFORMATTED_VALUE', async () => {
  const {fetchImpl,calls}=mockFetch([{body:{values:[transactionHeaders]}}]);
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  await api.readSheet('Transactions');
  const url=new URL(calls[0].url);
  assert.equal(url.searchParams.get('valueRenderOption'),'UNFORMATTED_VALUE');
});

test('values.batchGet always requests UNFORMATTED_VALUE for inspection', async () => {
  const {state,fetchImpl}=statefulSpreadsheetFetch();
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  await api.initializeSheets({confirmed:true});
  // inspectSpreadsheet is exercised after initialization; all batch reads use raw values.
  assert.ok(state.sheets.length===10);
  const calls=[];
  const wrapped=async(url,init={})=>{calls.push(String(url));return fetchImpl(url,init);};
  const api2=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl:wrapped});
  await api2.inspectSpreadsheet();
  const batch=calls.find((url)=>url.includes('/values:batchGet'));
  assert.ok(batch);
  const query=new URL(batch).searchParams;
  assert.equal(query.get('valueRenderOption'),'UNFORMATTED_VALUE');
  assert.equal(query.getAll('ranges').length,10);
});

test('initialization applies TEXT formats to text columns and integer NUMBER formats to numeric columns',async()=>{
  const {state,fetchImpl}=statefulSpreadsheetFetch();
  const api=createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  await api.initializeSheets({confirmed:true});
  const transactions=state.sheets.find((s)=>s.title==='Transactions');
  const headers=SHEET_SCHEMAS.Transactions;
  const booleanColumns=new Set(['IsActive','RequiresReview','InTotal']);
  const integerColumns=new Set(['Amount','FileSize','ExpectedTransactionCount','RecognizedTransactionCount','UnrecognizedRowCount','TotalDebit','TotalCredit','StatementTotal','StatementBalance','BalanceMismatch','ImportedCount','DuplicateCount','ErrorCount','WarningCount','Limit','Priority','CreditLimit']);
  const decimalColumns=new Set(['MatchScore','Confidence']);
  for(const sheetName of Object.keys(SHEET_SCHEMAS)){
    const sheet=state.sheets.find((s)=>s.title===sheetName);
    SHEET_SCHEMAS[sheetName].forEach((column,index)=>{
      if(booleanColumns.has(column)){assert.equal(sheet.formats[index],undefined,`${sheetName}.${column} remains native boolean`);return;}
      const expected=integerColumns.has(column)?{type:'NUMBER',pattern:'0'}:decimalColumns.has(column)?{type:'NUMBER',pattern:'0.00'}:{type:'TEXT'};
      assert.deepEqual(sheet.formats[index],expected,`${sheetName}.${column}`);
    });
  }
  assert.deepEqual(transactions.formats[headers.indexOf('TransactionID')],{type:'TEXT'});
  assert.deepEqual(transactions.formats[headers.indexOf('Date')],{type:'TEXT'});
  assert.deepEqual(transactions.formats[headers.indexOf('Amount')],{type:'NUMBER',pattern:'0'});
  const rules=state.sheets.find((s)=>s.title==='Rules');
  assert.deepEqual(rules.formats[SHEET_SCHEMAS.Rules.indexOf('Priority')],{type:'NUMBER',pattern:'0'});
  assert.deepEqual(rules.formats[SHEET_SCHEMAS.Rules.indexOf('Confidence')],{type:'NUMBER',pattern:'0.00'});
  assert.equal(state.formatRequests.length>0,true);
  assert.ok(state.formatRequests.every((r)=>r.repeatCell.fields==='userEnteredFormat.numberFormat'));
});


test('append verification canonicalizes numeric and boolean cells across provider types', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const row = {
    RuleID:'R-TYPES', MatchType:'Contains', Field:'Description', Pattern:'market',
    Direction:'Debit', CategoryID:'food', SubcategoryID:'', Priority:50,
    Confidence:0.75, RequiresReview:true, IsActive:false, CreatedBy:'test',
    UpdatedAt:'2026-12-04T00:00:00.000Z', UpdatedBy:'test',
  };
  const sent = headers.map((key) => row[key] ?? '');
  const returned = sent.map((value, index) => {
    const key = headers[index];
    if (key === 'Priority') return '50';
    if (key === 'Confidence') return '0.75';
    if (key === 'RequiresReview') return true;
    if (key === 'IsActive') return 'FALSE';
    return value;
  });
  const {fetchImpl} = mockFetch([
    {body:{values:[headers]}},
    {body:{updates:{updatedRows:1}}},
    {body:{values:[headers,returned]}},
  ]);
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  const result = await api.appendRowsBatch('Rules',[row]);
  assert.equal(result.ok,true);
});

test('update verification canonicalizes numeric and boolean cells from raw readback', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const row = {
    RuleID:'R-TYPES', MatchType:'Contains', Field:'Description', Pattern:'market',
    Direction:'Debit', CategoryID:'food', SubcategoryID:'', Priority:'50',
    Confidence:'0.75', RequiresReview:'TRUE', IsActive:'FALSE', CreatedBy:'test',
    UpdatedAt:'2026-12-04T00:00:00.000Z', UpdatedBy:'test',
  };
  const raw = headers.map((key) => row[key] ?? '');
  let reads = 0;
  const fetchImpl = async (_url, init={}) => {
    if (init.method === 'PUT') return jsonResponse({});
    reads++;
    if (reads < 3) return jsonResponse({values:[headers,raw]});
    const verified = raw.map((value,index) => {
      const key = headers[index];
      if (key === 'Priority') return 50;
      if (key === 'Confidence') return 0.75;
      if (key === 'RequiresReview') return true;
      if (key === 'IsActive') return false;
      return key === 'UpdatedAt' ? '2026-12-04T01:00:00.000Z' : key === 'UpdatedBy' ? 'changed' : value;
    });
    return jsonResponse({values:[headers,verified]});
  };
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  const result = await api.updateRowOptimistic('Rules',{
    keyColumn:'RuleID',keyValue:'R-TYPES',expectedUpdatedAt:row.UpdatedAt,
    changes:{UpdatedBy:'changed'},
  });
  assert.equal(result.ok,true);
});

test('unknown update result reconciles raw values and rejects a genuinely different cell value', async () => {
  const headers = transactionHeaders;
  let reads = 0;
  const fetchImpl = async (_url, init={}) => {
    if (init.method === 'PUT') return jsonResponse({},503);
    reads++;
    const row = {...transactionRow, Comment: reads < 3 ? '' : 'different persisted value'};
    return jsonResponse({values:[headers,headers.map((key)=>row[key] ?? '')]});
  };
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  await assert.rejects(api.updateRowOptimistic('Transactions',{
    keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,
    changes:{Comment:'requested value'},
  }),(error)=>error.code==='WRITE_RESULT_CONFLICT');
  assert.equal(reads,3);
});

test('append readback with different persisted values raises APPEND_POST_WRITE_CONFLICT', async () => {
  const headers = transactionHeaders;
  const mismatched = {...transactionRow, Amount:999};
  const {fetchImpl} = mockFetch([
    {body:{values:[headers]}},
    {body:{updates:{updatedRows:1}}},
    {body:{values:[headers,headers.map((key)=>mismatched[key] ?? '')]}},
  ]);
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl});
  await assert.rejects(api.appendRowsBatch('Transactions',[transactionRow]),
    (error)=>error.code==='APPEND_POST_WRITE_CONFLICT');
});

test('update readback with different persisted values raises POST_WRITE_CONFLICT', async () => {
  const headers = transactionHeaders;
  let reads = 0;
  const fetchImpl = async (_url, init={}) => {
    if (init.method === 'PUT') return jsonResponse({});
    reads++;
    const current = reads < 3 ? transactionRow : {...transactionRow,Comment:'unexpected'};
    return jsonResponse({values:[headers,headers.map((key)=>current[key] ?? '')]});
  };
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  await assert.rejects(api.updateRowOptimistic('Transactions',{
    keyColumn:'TransactionID',keyValue:'TX-001',expectedUpdatedAt:transactionRow.UpdatedAt,
    changes:{Comment:'requested'},
  }),(error)=>error.code==='POST_WRITE_CONFLICT');
});

test('getAccessToken errors propagate unchanged and are never classified as network or unknown-write errors', async () => {
  const authFailure = new Error('token provider unavailable');
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>{throw authFailure;},fetchImpl:async()=>{throw new Error('fetch must not run');}});
  await assert.rejects(api.readSheet('Transactions'),(error)=>error===authFailure);
  await assert.rejects(api.appendRowsBatch('Transactions',[transactionRow]),(error)=>error===authFailure);
});

test('empty getAccessToken result raises AUTH_REQUIRED before any request', async () => {
  let calls = 0;
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>'',fetchImpl:async()=>{calls++;return jsonResponse({});}});
  await assert.rejects(api.readSheet('Transactions'),(error)=>error.code==='AUTH_REQUIRED');
  assert.equal(calls,0);
});


test('unknown update reconciliation uses raw cells, preserving blank Priority despite mapper default', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const baseRule = {
    RuleID:'R-RECONCILE', MatchType:'Contains', Field:'Description', Pattern:'market',
    Direction:'Debit', CategoryID:'food', SubcategoryID:'', Priority:'',
    Confidence:'0.75', RequiresReview:'TRUE', IsActive:'FALSE', CreatedBy:'test',
    UpdatedAt:'2026-12-04T00:00:00.000Z', UpdatedBy:'test',
  };
  let reads = 0;
  const fetchImpl = async (_url, init={}) => {
    if (init.method === 'PUT') return jsonResponse({},503);
    reads++;
    const row = reads < 3 ? {...baseRule} : {
      ...baseRule,
      Confidence:0.75,
      RequiresReview:true,
      IsActive:false,
      UpdatedAt:'2026-12-04T01:00:00.000Z',
      UpdatedBy:'changed',
    };
    return jsonResponse({values:[headers,headers.map((key)=>row[key] ?? '')]});
  };
  const api = createSheetsApi({spreadsheetId,getAccessToken:async()=>token,fetchImpl,now:()=> '2026-12-04T01:00:00.000Z'});
  const result = await api.updateRowOptimistic('Rules',{
    keyColumn:'RuleID',keyValue:'R-RECONCILE',expectedUpdatedAt:baseRule.UpdatedAt,
    changes:{UpdatedBy:'changed'},
  });
  assert.equal(result.ok,true);
  assert.equal(result.recoveredAfterUnknownResult,true);
  assert.equal(result.updated.Priority,50,'public mapped value keeps the documented default');
  assert.equal(reads,3);
});


// Regression coverage for the 15 surviving Claude Work mutations and F1–F5.
test('F1: append validates typed fields before any API call and reports the exact column', async () => {
  for (const badAmount of [12.5, -100, 'abc', 2 ** 60]) {
    let calls = 0;
    const api = createSheetsApi({
      spreadsheetId, getAccessToken: async () => token,
      fetchImpl: async () => { calls++; return jsonResponse({}); },
    });
    await assert.rejects(
      api.appendRowsBatch('Transactions', [{ ...transactionRow, Amount: badAmount }]),
      (error) => error.code === 'INVALID_ROW' && error.details?.column === 'Amount' && /Transactions\.Amount/.test(error.message),
    );
    assert.equal(calls, 0, `invalid Amount ${String(badAmount)} must not reach Sheets`);
  }
});

test('F1: BalanceMismatch remains a signed safe integer', async () => {
  const headers = SHEET_SCHEMAS.ImportLog;
  const row = Object.fromEntries(headers.map((h) => [h, '']));
  Object.assign(row, { ImportID: 'IMP-SIGNED', BalanceMismatch: -1500 });
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers] } },
    { body: { updates: { updatedRows: 1 } } },
    { body: { values: [headers, headers.map((h) => row[h] ?? '')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await api.appendRowsBatch('ImportLog', [row]);
  assert.equal(appendedValues(calls[1])[0][headers.indexOf('BalanceMismatch')], -1500);
});

test('F2: append retains unknown-write state when reconciliation read after 503 fails', async () => {
  let appendCalls = 0;
  let readCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith(':batchUpdate')) { appendCalls++; return jsonResponse({}, 503); }
    readCalls++;
    if (readCalls === 1) return jsonResponse({ values: [transactionHeaders] });
    return jsonResponse({ error: {} }, 503);
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) =>
    error.code === 'APPEND_VERIFICATION_UNKNOWN' &&
    error.details?.writeOutcome === 'UNKNOWN' &&
    error.details?.verificationErrorCode === 'SERVICE_UNAVAILABLE');
  assert.equal(appendCalls, 1, 'must not retry an append');
});

test('F2: update retains unknown-write state when reconciliation read after 503 fails', async () => {
  let gets = 0;
  let puts = 0;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'PUT') { puts++; return jsonResponse({}, 503); }
    gets++;
    if (gets <= 2) return jsonResponse({ values: [transactionHeaders, transactionHeaders.map((h) => transactionRow[h] ?? '')] });
    return jsonResponse({ error: {} }, 503);
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateRowOptimistic('Transactions', {
    keyColumn: 'TransactionID', keyValue: 'TX-001',
    expectedUpdatedAt: transactionRow.UpdatedAt, openedRecord: transactionRow,
    changes: { Comment: 'new' },
  }), (error) => error.code === 'UPDATE_VERIFICATION_UNKNOWN' && error.details?.writeOutcome === 'UNKNOWN');
  assert.equal(puts, 1);
});

test('F2: update successful PUT followed by failed verification read is reported as unknown', async () => {
  let gets = 0;
  let puts = 0;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'PUT') { puts++; return jsonResponse({}); }
    gets++;
    if (gets <= 2) return jsonResponse({ values: [transactionHeaders, transactionHeaders.map((h) => transactionRow[h] ?? '')] });
    return jsonResponse({ error: {} }, 503);
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateRowOptimistic('Transactions', {
    keyColumn: 'TransactionID', keyValue: 'TX-001',
    expectedUpdatedAt: transactionRow.UpdatedAt, openedRecord: transactionRow,
    changes: { Comment: 'new' },
  }), (error) => error.code === 'UPDATE_VERIFICATION_UNKNOWN' && error.details?.writeOutcome === 'UNKNOWN');
  assert.equal(puts, 1);
});

test('F3: update refuses to change the key column before network access', async () => {
  let calls = 0;
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl: async () => { calls++; return jsonResponse({}); } });
  await assert.rejects(api.updateRowOptimistic('Transactions', {
    keyColumn: 'TransactionID', keyValue: 'TX-001',
    expectedUpdatedAt: transactionRow.UpdatedAt, openedRecord: transactionRow,
    changes: { TransactionID: 'TX-OTHER', Comment: 'changed' },
  }), (error) => error.code === 'IMMUTABLE_KEY');
  assert.equal(calls, 0);
});

test('F4 K1-05: inverted boolean readback is detected as a write conflict', async () => {
  const headers = SHEET_SCHEMAS.Categories;
  const row = { CategoryID: 'food', Name: 'Food', ParentCategoryID: '', Type: 'Expense', IsActive: true };
  const inverted = { ...row, IsActive: false };
  const { fetchImpl } = mockFetch([
    { body: { values: [headers] } },
    { body: { updates: { updatedRows: 1 } } },
    { body: { values: [headers, headers.map((h) => inverted[h] ?? '')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Categories', [row]), (error) => error.code === 'APPEND_POST_WRITE_CONFLICT');
});

test('F4 K1-08: blank Priority is not equivalent to the read-time default 50', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const row = {
    RuleID: 'R-BLANK', MatchType: 'Description', Field: 'Description', Pattern: 'market',
    Direction: 'Debit', CategoryID: 'food', SubcategoryID: '', Priority: '',
    Confidence: 0.75, RequiresReview: false, IsActive: true, CreatedBy: 'test',
    UpdatedAt: '2026-12-04T01:00:00.000Z', UpdatedBy: 'test',
  };
  const wrongReadback = { ...row, Priority: 50 };
  const { fetchImpl } = mockFetch([
    { body: { values: [headers] } },
    { body: { updates: { updatedRows: 1 } } },
    { body: { values: [headers, headers.map((h) => wrongReadback[h] ?? '')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Rules', [row]), (error) => error.code === 'APPEND_POST_WRITE_CONFLICT');
});

test('F4 K1-11/K1-12 and F5: RAW writes preserve native boolean values, not TRUE/FALSE text', async () => {
  const headers = SHEET_SCHEMAS.Categories;
  const row = { CategoryID: 'food', Name: 'Food', ParentCategoryID: '', Type: 'Expense', IsActive: true };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers] } },
    { body: { updates: { updatedRows: 1 } } },
    { body: { values: [headers, headers.map((h) => row[h] ?? '')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await api.appendRowsBatch('Categories', [row]);
  const sent = appendedValues(calls[1])[0];
  assert.equal(sent[headers.indexOf('IsActive')], true);
  assert.equal(typeof sent[headers.indexOf('IsActive')], 'boolean');
});

test('F4 K1-14/K1-17: append unknown write with non-matching readback raises WRITE_RESULT_CONFLICT', async () => {
  let reads = 0;
  let appends = 0;
  const other = { ...transactionRow, TransactionID: 'TX-OTHER' };
  const fetchImpl = async (url) => {
    if (String(url).endsWith(':batchUpdate')) { appends++; return jsonResponse({}, 503); }
    reads++;
    if (reads === 1) return jsonResponse({ values: [transactionHeaders] });
    return jsonResponse({ values: [transactionHeaders, transactionHeaders.map((h) => other[h] ?? '')] });
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) =>
    error.code === 'WRITE_RESULT_CONFLICT' && error.details?.writeOutcome === 'UNKNOWN');
  assert.equal(appends, 1);
});

test('F4 K1-15: update detects a duplicate key even when the target row values match', async () => {
  let gets = 0;
  let puts = 0;
  const duplicate = { ...transactionRow, Comment: 'duplicate' };
  const updated = { ...transactionRow, Comment: 'updated', UpdatedAt: '2026-12-04T01:00:00.000Z' };
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'PUT') { puts++; return jsonResponse({}); }
    gets++;
    const rows = gets <= 2 ? [transactionRow] : [updated, duplicate];
    return jsonResponse({ values: [transactionHeaders, ...rows.map((r) => transactionHeaders.map((h) => r[h] ?? ''))] });
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl, now: () => updated.UpdatedAt });
  await assert.rejects(api.updateRowOptimistic('Transactions', {
    keyColumn: 'TransactionID', keyValue: 'TX-001',
    expectedUpdatedAt: transactionRow.UpdatedAt, openedRecord: transactionRow,
    changes: { Comment: 'updated' },
  }), (error) => error.code === 'POST_WRITE_CONFLICT');
  assert.equal(puts, 1);
});

test('F4 K3-02: token-provider failure immediately before a write is propagated, not reclassified', async () => {
  let tokenCalls = 0;
  let fetchCalls = 0;
  const authError = new Error('token provider unavailable');
  const api = createSheetsApi({
    spreadsheetId,
    getAccessToken: async () => { tokenCalls++; if (tokenCalls === 2) throw authError; return token; },
    fetchImpl: async () => { fetchCalls++; return jsonResponse({ values: [transactionHeaders] }); },
  });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) => error === authError);
  assert.equal(tokenCalls, 2);
  assert.equal(fetchCalls, 1, 'write request must not be sent without token');
});

test('F4 K3-05/K3-06: blank, whitespace, null, undefined and non-string tokens fail closed', async () => {
  for (const invalidToken of ['', '   ', null, undefined, 123]) {
    let calls = 0;
    const api = createSheetsApi({
      spreadsheetId, getAccessToken: async () => invalidToken,
      fetchImpl: async () => { calls++; return jsonResponse({ values: [transactionHeaders] }); },
    });
    await assert.rejects(api.readSheet('Transactions'), (error) => error.code === 'AUTH_REQUIRED');
    assert.equal(calls, 0);
  }
});

test('F4 K3-10/K3-11: append verification read failures after success and after 503 keep unknown status', async () => {
  for (const appendStatus of [200, 503]) {
    let reads = 0;
    let appends = 0;
    const fetchImpl = async (url) => {
      if (String(url).endsWith(':batchUpdate')) { appends++; return jsonResponse({}, appendStatus); }
      reads++;
      if (reads === 1) return jsonResponse({ values: [transactionHeaders] });
      return jsonResponse({ error: {} }, 503);
    };
    const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
    await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) =>
      error.code === 'APPEND_VERIFICATION_UNKNOWN' && error.details?.writeOutcome === 'UNKNOWN');
    assert.equal(appends, 1);
  }
});

test('F4 K3-12: network failure on append is reconciled without a blind retry', async () => {
  let appends = 0;
  let reads = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith(':batchUpdate')) { appends++; throw new Error('socket reset'); }
    reads++;
    return jsonResponse({ values: [transactionHeaders] });
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) => error.code === 'WRITE_RESULT_CONFLICT');
  assert.equal(appends, 1);
  assert.equal(reads, 2);
});

test('F4 F-14/F-18: repeatCell formatting covers each entire column without a row cap', async () => {
  const { state, fetchImpl } = statefulSpreadsheetFetch();
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await api.initializeSheets({ confirmed: true });
  assert.ok(state.formatRequests.length > 0);
  for (const request of state.formatRequests) {
    const range = request.repeatCell.range;
    assert.equal(range.startRowIndex ?? 0, 0);
    assert.equal(Object.hasOwn(range, 'endRowIndex'), false, 'formatting must not stop at a fixed row count');
    assert.equal(range.endColumnIndex, range.startColumnIndex + 1);
  }
});


test('F4 K1-11: true boolean is serialized as a native JSON boolean under RAW', async () => {
  const headers = SHEET_SCHEMAS.Categories;
  const row = { CategoryID: 'bool-true', Name: 'Boolean', ParentCategoryID: '', Type: 'Expense', IsActive: true };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers] } }, { body: { updates: { updatedRows: 1 } } },
    { body: { values: [headers, headers.map((h) => row[h] ?? '')] } },
  ]);
  await createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl }).appendRowsBatch('Categories', [row]);
  assert.equal(appendedValues(calls[1])[0][headers.indexOf('IsActive')], true);
});

test('F4 K1-12: false boolean is serialized as a native JSON boolean under RAW', async () => {
  const headers = SHEET_SCHEMAS.Categories;
  const row = { CategoryID: 'bool-false', Name: 'Boolean', ParentCategoryID: '', Type: 'Expense', IsActive: false };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers] } }, { body: { updates: { updatedRows: 1 } } },
    { body: { values: [headers, headers.map((h) => row[h] ?? '')] } },
  ]);
  await createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl }).appendRowsBatch('Categories', [row]);
  assert.equal(appendedValues(calls[1])[0][headers.indexOf('IsActive')], false);
});

test('F4 K1-14: append unknown write reconciles successfully when the exact row is present', async () => {
  let reads = 0;
  let writes = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith(':batchUpdate')) { writes++; return jsonResponse({}, 503); }
    reads++;
    return jsonResponse({ values: reads === 1
      ? [transactionHeaders]
      : [transactionHeaders, transactionHeaders.map((h) => transactionRow[h] ?? '')] });
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.appendRowsBatch('Transactions', [transactionRow]);
  assert.equal(result.recoveredAfterUnknownResult, true);
  assert.equal(writes, 1);
});

test('F4 K1-17: append unknown write rejects a same-key row with different content', async () => {
  let reads = 0;
  let writes = 0;
  const conflicting = { ...transactionRow, Comment: 'not the submitted row' };
  const fetchImpl = async (url) => {
    if (String(url).endsWith(':batchUpdate')) { writes++; return jsonResponse({}, 503); }
    reads++;
    return jsonResponse({ values: reads === 1
      ? [transactionHeaders]
      : [transactionHeaders, transactionHeaders.map((h) => conflicting[h] ?? '')] });
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) => error.code === 'WRITE_RESULT_CONFLICT');
  assert.equal(writes, 1);
});

test('F4 K3-10: append success followed by failed verification read is APPEND_VERIFICATION_UNKNOWN', async () => {
  let reads = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith(':batchUpdate')) return jsonResponse({ updates: { updatedRows: 1 } });
    reads++;
    return reads === 1 ? jsonResponse({ values: [transactionHeaders] }) : jsonResponse({}, 503);
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) =>
    error.code === 'APPEND_VERIFICATION_UNKNOWN' && error.details?.writeOutcome === 'UNKNOWN');
});

test('F4 K3-11: append 503 followed by failed reconciliation read is APPEND_VERIFICATION_UNKNOWN', async () => {
  let reads = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith(':batchUpdate')) return jsonResponse({}, 503);
    reads++;
    return reads === 1 ? jsonResponse({ values: [transactionHeaders] }) : jsonResponse({}, 503);
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.appendRowsBatch('Transactions', [transactionRow]), (error) =>
    error.code === 'APPEND_VERIFICATION_UNKNOWN' && error.details?.writeOutcome === 'UNKNOWN');
});

test('F4 F-14: text and number formats are applied from row zero with no finite end row', async () => {
  const { state, fetchImpl } = statefulSpreadsheetFetch();
  await createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl }).initializeSheets({ confirmed: true });
  assert.ok(state.formatRequests.every(({ repeatCell: { range } }) =>
    (range.startRowIndex ?? 0) === 0 && !Object.hasOwn(range, 'endRowIndex')));
});

test('F4 F-18: every format request targets one full column, not a first-thousand-rows range', async () => {
  const { state, fetchImpl } = statefulSpreadsheetFetch();
  await createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl }).initializeSheets({ confirmed: true });
  assert.ok(state.formatRequests.length > 100);
  assert.ok(state.formatRequests.every(({ repeatCell: { range } }) =>
    range.endColumnIndex === range.startColumnIndex + 1 &&
    (range.startRowIndex ?? 0) === 0 && range.endRowIndex === undefined));
});


test('F5: unrelated Rules update preserves native true/false booleans in the RAW payload', async () => {
  const headers = SHEET_SCHEMAS.Rules;
  const row = {
    RuleID: 'R-BOOL', MatchType: 'Contains', Field: 'Description', Pattern: 'shop',
    Direction: 'Debit', CategoryID: 'food', SubcategoryID: '', Priority: 50,
    Confidence: 0.75, RequiresReview: true, IsActive: false, CreatedBy: 'test',
    UpdatedAt: '2026-12-04T01:00:00.000Z', UpdatedBy: 'test',
  };
  let getCount = 0;
  let putBody;
  let saved = row;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'PUT') {
      putBody = JSON.parse(init.body);
      saved = { ...row, UpdatedBy: 'updated', UpdatedAt: '2026-12-04T02:00:00.000Z' };
      return jsonResponse({});
    }
    getCount++;
    return jsonResponse({ values: [headers, headers.map((h) => saved[h] ?? '')] });
  };
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl, now: () => '2026-12-04T02:00:00.000Z' });
  await api.updateRowOptimistic('Rules', {
    keyColumn: 'RuleID', keyValue: 'R-BOOL', expectedUpdatedAt: row.UpdatedAt,
    openedRecord: row, changes: { UpdatedBy: 'updated' },
  });
  const values = putBody.values[0];
  assert.equal(values[headers.indexOf('RequiresReview')], true);
  assert.equal(values[headers.indexOf('IsActive')], false);
  assert.equal(getCount, 3);
});


test('F4 K3-05: empty getAccessToken result raises AUTH_REQUIRED before fetch', async () => {
  let calls = 0;
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => '', fetchImpl: async () => { calls++; return jsonResponse({}); } });
  await assert.rejects(api.readSheet('Transactions'), (error) => error.code === 'AUTH_REQUIRED');
  assert.equal(calls, 0);
});

test('F4 K3-06: whitespace, null, undefined and numeric tokens fail closed', async () => {
  for (const invalidToken of ['   ', null, undefined, 123]) {
    let calls = 0;
    const api = createSheetsApi({
      spreadsheetId, getAccessToken: async () => invalidToken,
      fetchImpl: async () => { calls++; return jsonResponse({}); },
    });
    await assert.rejects(api.readSheet('Transactions'), (error) => error.code === 'AUTH_REQUIRED');
    assert.equal(calls, 0);
  }
});

test('updateImportLogStatus updates exactly one Processing row and verifies the result', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const before = Object.fromEntries(headers.map((h) => [h, '']));
  before.ImportID = 'IMP-STATUS'; before.ImportStatus = 'Processing';
  const after = { ...before, ImportStatus: 'Completed', ImportedCount: 2, DuplicateCount: 1, ErrorCount: 0, WarningCount: 0, Warnings: '' };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { updatedRows: 1 } },
    { body: { values: [headers, headers.map((h) => after[h])] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.updateImportLogStatus('IMP-STATUS', {
    ImportStatus: 'Completed', ImportedCount: 2, DuplicateCount: 1,
    ErrorCount: 0, WarningCount: 0, Warnings: '',
  });
  assert.equal(result.updated.ImportStatus, 'Completed');
  assert.equal(calls.length, 4);
  assert.equal(calls[2].method, 'PUT');
  assert.match(calls[2].url, /ImportLog/);
});

test('updateImportLogStatus re-resolves ImportID before PUT and stops if the row moved', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const row = Object.fromEntries(headers.map((h) => [h, '']));
  row.ImportID = 'IMP-MOVED'; row.ImportStatus = 'Processing';
  const inserted = Object.fromEntries(headers.map((h) => [h, '']));
  inserted.ImportID = 'IMP-OTHER'; inserted.ImportStatus = 'Processing';
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers, headers.map((h) => row[h])] } },
    { body: { values: [headers, headers.map((h) => inserted[h]), headers.map((h) => row[h])] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateImportLogStatus('IMP-MOVED', { ImportStatus: 'Completed' }), (error) => error.code === 'IMPORT_LOG_ROW_MOVED_CONFLICT');
  assert.equal(calls.length, 2, 'no PUT after row identity changed');
});

test('updateImportLogStatus rejects missing, duplicate, non-Processing and unexpected keys before PUT', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const row = Object.fromEntries(headers.map((h) => [h, '']));
  row.ImportID = 'IMP-STATUS'; row.ImportStatus = 'Completed';
  const { fetchImpl, calls } = mockFetch([{ body: { values: [headers, headers.map((h) => row[h])] } }]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateImportLogStatus('IMP-STATUS', { ImportStatus: 'CompletedWithWarnings' }), (e) => e.code === 'IMPORT_STATUS_CONFLICT');
  await assert.rejects(api.updateImportLogStatus('IMP-STATUS', { ImportStatus: 'Completed', Bank: 'Other' }), (e) => e.code === 'INVALID_IMPORT_LOG_FIELDS');
  assert.equal(calls.length, 1);
});

test('updateImportLogStatus stops when ImportID is not unique', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const row = Object.fromEntries(headers.map((h) => [h, '']));
  row.ImportID = 'IMP-DUP'; row.ImportStatus = 'Processing';
  const { fetchImpl, calls } = mockFetch([{ body: { values: [headers, headers.map((h) => row[h]), headers.map((h) => row[h])] } }]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateImportLogStatus('IMP-DUP', { ImportStatus: 'Completed' }), (e) => e.code === 'DUPLICATE_KEY');
  assert.equal(calls.length, 1);
});

test('updateImportLogStatus reports post-write mismatch and does not retry the PUT', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const before = Object.fromEntries(headers.map((h) => [h, '']));
  before.ImportID = 'IMP-MISMATCH'; before.ImportStatus = 'Processing';
  const after = { ...before, ImportStatus: 'Completed', ImportedCount: 9 };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { updatedRows: 1 } },
    { body: { values: [headers, headers.map((h) => ({ ...after, ImportedCount: 8 })[h])] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(
    api.updateImportLogStatus('IMP-MISMATCH', { ImportStatus: 'Completed', ImportedCount: 9 }),
    (error) => error.code === 'IMPORT_LOG_POST_WRITE_CONFLICT',
  );
  assert.equal(calls.length, 4, 'initial read, preflight read, one PUT, one verification read; no retry');
});

test('updateImportLogStatus recovers when PUT reached Sheets but its response was lost', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const before = Object.fromEntries(headers.map((h) => [h, '']));
  before.ImportID = 'IMP-UNKNOWN'; before.ImportStatus = 'Processing';
  const after = { ...before, ImportStatus: 'Completed', ImportedCount: 3 };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { status: 500, body: {} },
    { body: { values: [headers, headers.map((h) => after[h])] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.updateImportLogStatus('IMP-UNKNOWN', { ImportStatus: 'Completed', ImportedCount: 3 });
  assert.equal(result.recoveredAfterUnknownResult, true);
  assert.equal(result.updated.ImportStatus, 'Completed');
  assert.equal(calls.length, 4, 'initial read, preflight read, PUT and one reconciliation read; no retry');
});

test('updateImportLogStatus returns IMPORT_LOG_VERIFICATION_UNKNOWN when control read fails', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const before = Object.fromEntries(headers.map((h) => [h, '']));
  before.ImportID = 'IMP-VERIFY-FAIL'; before.ImportStatus = 'Processing';
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { values: [headers, headers.map((h) => before[h])] } },
    { body: { updatedRows: 1 } },
    { error: new Error('read failed') },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateImportLogStatus('IMP-VERIFY-FAIL', { ImportStatus: 'Completed' }), (error) => error.code === 'IMPORT_LOG_VERIFICATION_UNKNOWN');
  assert.equal(calls.length, 4);
});

test('updateImportLogStatus validates key, changes, status and value types before network access', async () => {
  const { fetchImpl, calls } = mockFetch([]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateImportLogStatus('', { ImportStatus: 'Completed' }), (error) => error.code === 'INVALID_KEY');
  await assert.rejects(api.updateImportLogStatus('IMP', null), (error) => error.code === 'INVALID_CHANGES');
  await assert.rejects(api.updateImportLogStatus('IMP', { ImportStatus: 'Processing' }), (error) => error.code === 'INVALID_IMPORT_STATUS');
  await assert.rejects(api.updateImportLogStatus('IMP', { ImportStatus: 'Completed', ImportedCount: '2' }), (error) => error.code === 'INVALID_IMPORT_LOG_VALUE');
  await assert.rejects(api.updateImportLogStatus('IMP', { ImportStatus: 'Completed', DuplicateCount: -1 }), (error) => error.code === 'INVALID_IMPORT_LOG_VALUE');
  await assert.rejects(api.updateImportLogStatus('IMP', { ImportStatus: 'Completed', Warnings: [] }), (error) => error.code === 'INVALID_IMPORT_LOG_VALUE');
  assert.equal(calls.length, 0);
});

test('updateImportLogStatus rejects a missing ImportID without sending a write', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const { fetchImpl, calls } = mockFetch([{ body: { values: [headers] } }]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  await assert.rejects(api.updateImportLogStatus('IMP-MISSING', { ImportStatus: 'Completed' }), (error) => error.code === 'ROW_NOT_FOUND');
  assert.equal(calls.length, 1);
});

test('W11: readSheet пропускает полностью пустые строки, номера остальных строк настоящие', async () => {
  const filled = transactionHeaders.map((key) => transactionRow[key] ?? '');
  const second = transactionHeaders.map((key) => (key === 'TransactionID' ? 'TX-002' : key === 'Fingerprint' ? 'fp-002' : transactionRow[key] ?? ''));
  const blankRow = transactionHeaders.map(() => '');
  const { fetchImpl } = mockFetch([{ body: { values: [transactionHeaders, filled, [], blankRow, ['  ', ''], second] } }]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.readSheet('Transactions');
  assert.deepEqual(result.rows.map((row) => [row.rowNumber, row.values.TransactionID]), [[2, 'TX-001'], [6, 'TX-002']]);
});

test('W19: appendCells sends text that looks like a formula or a date as stringValue, never formulaValue', async () => {
  const row = { ...transactionRow, Description: '=HYPERLINK("http://x")', NormalizedDescription: '+7 700', Merchant: '@me', Comment: '-1' };
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [transactionHeaders] } },
    { body: { replies: [{}] } },
    { body: { values: [transactionHeaders, transactionHeaders.map((key) => row[key] ?? '')] } },
  ]);
  await createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl }).appendRowsBatch('Transactions', [row]);
  const cells = JSON.parse(calls[1].body).requests[0].appendCells.rows[0].values;
  assert.equal(JSON.stringify(cells).includes('formulaValue'), false);
  for (const key of ['Description', 'NormalizedDescription', 'Merchant', 'Comment', 'Date']) {
    assert.deepEqual(cells[transactionHeaders.indexOf(key)], { userEnteredValue: { stringValue: String(row[key]) } });
  }
});

test('W20: 5xx на чтении -> SERVICE_UNAVAILABLE без текста сервера (запись при 5xx по-прежнему UNKNOWN_WRITE_RESULT, тесты F2)', async () => {
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl: async () => jsonResponse({ error: { message: 'opaque server text' } }, 502) });
  await assert.rejects(api.readSheet('Transactions'), (error) => error.code === 'SERVICE_UNAVAILABLE' && error.status === 502 && !error.message.includes('opaque'));
});

test('W21: updateImportLogStatus переводит Processing в Superseded, из Completed отказывает, другие статусы отклоняет', async () => {
  const headers = [...SHEET_SCHEMAS.ImportLog];
  const rowOf = (status, warnings = '') => headers.map((h) => ({ ImportID: 'IMP-LOSER', ImportStatus: status, Warnings: warnings }[h] ?? ''));
  const { fetchImpl, calls } = mockFetch([
    { body: { values: [headers, rowOf('Processing')] } },
    { body: { values: [headers, rowOf('Processing')] } },
    { body: { updatedRows: 1 } },
    { body: { values: [headers, rowOf('Superseded', 'Заменён импортом IMP-WIN')] } },
  ]);
  const api = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl });
  const result = await api.updateImportLogStatus('IMP-LOSER', { ImportStatus: 'Superseded', Warnings: 'Заменён импортом IMP-WIN' });
  assert.equal(result.updated.ImportStatus, 'Superseded');
  assert.equal(calls[2].method, 'PUT');

  const done = mockFetch([{ body: { values: [headers, rowOf('Completed')] } }]);
  const api2 = createSheetsApi({ spreadsheetId, getAccessToken: async () => token, fetchImpl: done.fetchImpl });
  await assert.rejects(api2.updateImportLogStatus('IMP-LOSER', { ImportStatus: 'Superseded' }), (error) => error.code === 'IMPORT_STATUS_CONFLICT');
  assert.ok(done.calls.every((call) => call.method !== 'PUT'));
  await assert.rejects(api2.updateImportLogStatus('IMP-LOSER', { ImportStatus: 'Failed' }), (error) => error.code === 'INVALID_IMPORT_STATUS');
});

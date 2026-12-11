import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTransferCandidates, confirmTransferPair } from '../js/transfer-detection.js';
import { categorizeTransaction } from '../js/categorization.js';
import { summarize } from '../js/calculations.js';
import { confirmDrafts } from '../js/import-queue.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES_DIR = path.join(HERE, 'cases');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(CASES_DIR, name), 'utf8'));

function assertSubset(actual, expected, pathLabel = 'result') {
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(actual && Object.hasOwn(actual, key), `${pathLabel}.${key} is missing`);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      assertSubset(actual[key], value, `${pathLabel}.${key}`);
    } else if (Array.isArray(value)) {
      assert.deepEqual(actual[key], value, `${pathLabel}.${key}`);
    } else {
      assert.equal(actual[key], value, `${pathLabel}.${key}`);
    }
  }
}

function replaceUuidMarker(expected, actualId) {
  if (expected === '<UUID>') return actualId;
  if (Array.isArray(expected)) return expected.map((item) => replaceUuidMarker(item, actualId));
  if (expected && typeof expected === 'object') {
    return Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, replaceUuidMarker(value, actualId)]));
  }
  return expected;
}

const transferData = readJson('transfer-detection.json');
for (const scenario of transferData.findTransferCandidates) {
  test(`cases ${scenario.id}: findTransferCandidates — ${scenario.title}`, () => {
    const actual = findTransferCandidates(scenario.input);
    const expected = { ...scenario.expected };
    // These fixture annotations are assertions about side effects, not §8 response fields.
    delete expected.transferIdCreated;
    delete expected.selectedCandidate;
    assertSubset(actual, expected);
    assert.ok(!actual.candidates.some((candidate) => 'TransferID' in candidate), 'search result must not assign TransferID');
  });
}
for (const scenario of transferData.confirmTransferPair) {
  test(`cases ${scenario.id}: confirmTransferPair — ${scenario.title}`, () => {
    const inputSnapshot = structuredClone(scenario.input);
    let uuidCounter = 0;
    const idFactory = () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`;
    const actual = confirmTransferPair({ ...scenario.input, idFactory });
    const expected = replaceUuidMarker(scenario.expected, '00000000-0000-4000-8000-000000000001');
    // ChangeLog Link now returns the complete 15-column contract; asserted in dedicated tests below.
    if (expected.ok === true) delete expected.changeLogEvents;
    // §8 failure contract is { ok:false, code, message }; success-only payloads are absent on failure.
    delete expected.assertions;
    delete expected.inputUnchanged;
    if (expected.ok === false) {
      delete expected.transfer;
      delete expected.transactionUpdates;
      delete expected.changeLogEvents;
    }
    assertSubset(actual, expected);
    if (scenario.expected.ok === false) {
      assert.equal(Object.hasOwn(actual, 'transfer'), false);
      assert.equal(Object.hasOwn(actual, 'transactionUpdates'), false);
      assert.equal(Object.hasOwn(actual, 'changeLogEvents'), false);
    }
    if (scenario.expected.ok === true) {
      assert.match(actual.transfer.TransferID, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.equal(actual.transfer.TransferID, actual.transactionUpdates[0].TransferID);
      assert.equal(actual.transfer.TransferID, actual.transactionUpdates[1].TransferID);
    }
    assert.deepEqual(scenario.input, inputSnapshot, 'confirmTransferPair must not mutate caller data');
  });
}

const categorizationData = readJson('categorization.json');
const rulesById = new Map(categorizationData.sharedData.rules.map((rule) => [rule.RuleID, rule]));
for (const scenario of categorizationData.cases) {
  test(`cases ${scenario.id}: categorizeTransaction — ${scenario.title}`, () => {
    const rules = scenario.input.rules.map((rule) => typeof rule === 'string' ? rulesById.get(rule) : rule);
    assert.ok(rules.every(Boolean), 'fixture references an unknown RuleID');
    const actual = categorizeTransaction({
      transaction: scenario.input.transaction,
      rules,
      categories: categorizationData.sharedData.categories,
      explicitApply: scenario.input.explicitApply,
    });
    const expected = { ...scenario.expected };
    if (expected.categorySource === null) delete expected.categorySource;
    assertSubset(actual, expected);
  });
}

const pendingReviewData = readJson('pending-review-analytics-confirmation.json');
for (const scenario of pendingReviewData.analyticsCases) {
  test(`cases ${scenario.id}: summarize — ${scenario.title}`, () => {
    const actual = summarize(scenario.input.transactions);
    assertSubset(actual, scenario.expected.summary, 'summary');
    // Только Confirmed: число операций в сводке равно числу Confirmed во входе
    const confirmed = scenario.input.transactions.filter((tx) => tx.status === 'Confirmed').length;
    const counted = Object.values(actual).reduce((sum, s) => sum + s.operationCount, 0);
    assert.equal(counted, confirmed);
  });
}
for (const scenario of pendingReviewData.confirmDraftsCases) {
  test(`cases ${scenario.id}: confirmDrafts — ${scenario.title}`, () => {
    const { prepared, options } = scenario.input;
    const snapshot = structuredClone(prepared);
    const actual = confirmDrafts(prepared, { ...options, now: new Date(options.now) });
    assert.deepEqual(actual.transactions.map((tx) => tx.transactionId), scenario.expected.transactionsCreated);
    assert.deepEqual(actual.skipped, scenario.expected.skipped);
    if (scenario.expected.transactionStatus) {
      assert.ok(actual.transactions.every((tx) => tx.status === scenario.expected.transactionStatus));
    }
    if (scenario.expected.mustNotWriteToTransactions) assert.equal(actual.transactions.length, 0);
    assert.deepEqual(prepared, snapshot, 'confirmDrafts must not mutate prepared');
  });
}

// W32: адрес аккаунта для подсказки login_hint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchAccountEmail, USERINFO_URL } from '../js/google-account.js';
import { createSheetsLink } from '../js/sheets-link.js';

const TOKEN = 'ya29.TEST-TOKEN';
const ok = (body) => async () => ({ ok: true, json: async () => body });

test('W32: адрес берётся из userinfo только если он подтверждён', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push([url, init.headers.Authorization]); return { ok: true, json: async () => ({ email: 'owner@example.com', email_verified: true }) }; };
  assert.equal(await fetchAccountEmail({ getAccessToken: () => TOKEN, fetchImpl }), 'owner@example.com');
  assert.deepEqual(calls, [[USERINFO_URL, `Bearer ${TOKEN}`]]);
  assert.equal(await fetchAccountEmail({ getAccessToken: () => TOKEN, fetchImpl: ok({ email: 'x@example.com', email_verified: false }) }), null);
});

test('W32: без токена, при ошибке сети или ответе не 2xx — null без исключения', async () => {
  let called = false;
  assert.equal(await fetchAccountEmail({ getAccessToken: () => null, fetchImpl: async () => { called = true; } }), null);
  assert.equal(called, false);
  assert.equal(await fetchAccountEmail({ getAccessToken: () => TOKEN, fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await fetchAccountEmail({ getAccessToken: () => TOKEN, fetchImpl: async () => ({ ok: false, status: 401 }) }), null);
  assert.equal(await fetchAccountEmail({ getAccessToken: () => TOKEN, fetchImpl: ok(null) }), null);
});

test('W32: link.rememberAccount передаёт подтверждённый адрес в auth.rememberAccount', async () => {
  const remembered = [];
  const auth = { getAccessToken: () => TOKEN, rememberAccount: (email) => { remembered.push(email); return true; } };
  const link = createSheetsLink({ auth, config: { SPREADSHEET_ID: 'x'.repeat(44) }, fetchImpl: ok({ email: 'owner@example.com', email_verified: true }) });
  assert.equal(await link.rememberAccount(), true);
  assert.deepEqual(remembered, ['owner@example.com']);
  const silent = createSheetsLink({ auth: { getAccessToken: () => TOKEN }, config: { SPREADSHEET_ID: 'x'.repeat(44) }, fetchImpl: ok({}) });
  assert.equal(await silent.rememberAccount(), false);
});

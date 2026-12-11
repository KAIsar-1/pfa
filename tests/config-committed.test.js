// Ограждение: в закоммиченной версии js/config.js вместо настоящих значений стоят заглушки REPLACE_WITH_….
// Локально файл может содержать настоящие значения (skip-worktree), но в коммит они попасть не должны.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const shown = spawnSync('git', ['show', 'HEAD:js/config.js'], { cwd: root, encoding: 'utf8' });

test('закоммиченный js/config.js содержит заглушки, а не настоящие CLIENT_ID и SPREADSHEET_ID', { skip: shown.status !== 0 ? 'нет git или коммита' : false }, () => {
  const value = (key) => shown.stdout.match(new RegExp('^\\s*' + key + ":\\s*'([^']*)'", 'm'))?.[1];
  assert.equal(value('SPREADSHEET_ID'), 'REPLACE_WITH_SPREADSHEET_ID');
  assert.equal(value('CLIENT_ID'), 'REPLACE_WITH_CLIENT_ID.apps.googleusercontent.com');
  assert.match(value('PAGES_URL') ?? '', /^http:\/\/localhost(:\d+)?$/);
});

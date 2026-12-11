// Ограждение: что можно и что нельзя хранить в закоммиченном js/config.js.
// CLIENT_ID и адрес сайта не секретны и нужны сайту на GitHub Pages; ID таблицы — только заглушка,
// его задают на каждом устройстве (js/spreadsheet-setting.js). Локальная копия файла может отличаться
// (git update-index --skip-worktree js/config.js), поэтому проверяется версия из коммита.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const shown = spawnSync('git', ['show', 'HEAD:js/config.js'], { cwd: root, encoding: 'utf8' });
const skip = shown.status !== 0 ? 'нет git или коммита' : false;
const value = (key) => shown.stdout.match(new RegExp('^\\s*' + key + ":\\s*'([^']*)'", 'm'))?.[1];

test('закоммиченный js/config.js: ID таблицы — только заглушка', { skip }, () => {
  assert.equal(value('SPREADSHEET_ID'), 'REPLACE_WITH_SPREADSHEET_ID');
});

test('закоммиченный js/config.js: CLIENT_ID и адрес сайта годятся для GitHub Pages', { skip }, () => {
  assert.match(value('CLIENT_ID') ?? '', /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/);
  assert.match(value('PAGES_URL') ?? '', /^https:\/\/[a-z0-9-]+\.github\.io$/, 'origin без пути и слэша');
});

test('закоммиченный js/config.js: нет похожих на секреты значений', { skip }, () => {
  assert.doesNotMatch(shown.stdout, /CLIENT_SECRET|GOCSPX-|AIza[0-9A-Za-z_-]{20,}|ya29\.|refresh_token/i);
  const withoutClientId = shown.stdout.replace(value('CLIENT_ID') ?? '', '');
  const ids = withoutClientId.match(/[A-Za-z0-9_-]{40,}/g) ?? [];
  assert.deepEqual(ids, [], 'длинных идентификаторов (вроде ID таблицы) в файле нет');
});

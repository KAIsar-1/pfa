// tests/check-leaks.test.js
// Запуск: node --test
// Все данные выдуманные. Сеть и реальные файлы не используются.
// Файл работает и как CommonJS, и как ES-модуль (зависит от "type" в package.json).

const load = (name) => (typeof require === 'function' ? require(name) : process.getBuiltinModule(name));
const { test } = load('node:test');
const assert = load('node:assert/strict');
const fs = load('node:fs');
const os = load('node:os');
const path = load('node:path');
const { spawnSync } = load('node:child_process');

const SCRIPT = path.resolve(path.dirname(process.argv[1]), '..', 'scripts', 'check-leaks.mjs');

// Выдуманные значения.
const FAKE_NAME = 'Тестовый Получатель Альфа';
const FAKE_NAME_2 = 'Vymyshlennyj Magazin Bravo';
const FAKE_ACCOUNT = 'KZ00FAKE000000000001';
const FAKE_CARD = '9999 0000 1111 2222';
const FAKE_HASH = 'abcdef0123456789abcdef0123456789';
const FAKE_AMOUNT = 1234.5;
const FAKE_AMOUNT_2 = 98765.43;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};
delete GIT_ENV.GIT_DIR;
delete GIT_ENV.GIT_WORK_TREE;
delete GIT_ENV.GIT_INDEX_FILE;

function git(cwd, ...args) {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: GIT_ENV, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `git ${args[0]} завершился с ошибкой`);
  return r.stdout.trim();
}

function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-leaks-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  // Не зависим от глобальных настроек машины: на Windows часто включён core.autocrlf.
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'core.safecrlf', 'false');
  return { root, repo };
}

function writeFile(repo, rel, content) {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(repo, msg) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD');
}

function writeGolden(root, data) {
  const file = path.join(root, 'golden.json');
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

function run(golden, repo, extra = []) {
  const r = spawnSync(process.execPath, [SCRIPT, '--golden', golden, '--repo', repo, ...extra], {
    encoding: 'utf8',
    env: GIT_ENV,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
}

test('находка в рабочем дереве (в том числе с другим регистром)', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'src/data.txt', `первая строка\nплатёж: ${FAKE_NAME}\n${FAKE_NAME.toUpperCase()}\n`);
  commitAll(repo, 'init');
  const golden = writeGolden(root, { operations: [{ counterparty: FAKE_NAME }] });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /имя\tWORKTREE\tsrc\/data\.txt:2/);
  assert.match(r.out, /имя\tWORKTREE\tsrc\/data\.txt:3/);
});

test('находка только в старом коммите после удаления файла', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'old/statement.csv', `дата;описание\n2000-01-01;${FAKE_NAME_2}\n`);
  writeFile(repo, 'README.md', 'чисто\n');
  const leaked = commitAll(repo, 'добавили файл');
  fs.rmSync(path.join(repo, 'old'), { recursive: true });
  commitAll(repo, 'удалили файл');
  const golden = writeGolden(root, { rows: [{ title: FAKE_NAME_2 }] });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`имя\t${leaked.slice(0, 8)}\told/statement.csv:2`), r.out);
  assert.ok(!r.out.includes('WORKTREE\told/statement.csv'), 'в рабочем дереве файла уже нет');
  assert.match(r.out, /рабочая копия 0, история 1/);
});

test('суммы в разных написаниях', (t) => {
  const { root, repo } = makeSandbox(t);
  const lines = [
    'a 1234.50 a', //             1
    'b 1234,50 b', //             2
    'c 1 234,50 c', //            3 обычный пробел
    'd 1\u00a0234,50 d', //       4 неразрывный пробел
    'e 1\u202f234,50 e', //       5 узкий неразрывный пробел
    'f 123450 f', //              6 минимальные единицы
    'g 1234.5 g', //              7 без хвостового нуля
    'h 1,234.50 h', //            8 английская группировка
    'ничего общего: 123 штуки, 12345 строк', // 9 не должно сработать
  ];
  writeFile(repo, 'sums.txt', lines.join('\n') + '\n');
  commitAll(repo, 'init');
  // 123 короче 4 цифр и не ищется; 12.0 и 5 тоже.
  const golden = writeGolden(root, { amount: FAKE_AMOUNT, small: 123, tiny: 5 });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  for (let n = 1; n <= 8; n++) {
    assert.match(r.out, new RegExp(`сумма\\tWORKTREE\\tsums\\.txt:${n}(\\n|$)`), `строка ${n} не найдена\n${r.out}`);
  }
  assert.doesNotMatch(r.out, /sums\.txt:9(\n|$)/);
  assert.match(r.out, /слишком короткие: строк 0, чисел 2/);
});

test('идентификаторы, номера карт и хеши ищутся как есть', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'ids.txt',
    `счёт ${FAKE_ACCOUNT}\nкарта 99990000 1111 2222\nкарта слитно 9999000011112222\nhash ${FAKE_HASH}\n`,
  );
  commitAll(repo, 'init');
  const golden = writeGolden(root, { account: FAKE_ACCOUNT, card: FAKE_CARD, h: FAKE_HASH });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /идентификатор\tWORKTREE\tids\.txt:1/);
  assert.match(r.out, /идентификатор\tWORKTREE\tids\.txt:3/);
  assert.match(r.out, /хеш\tWORKTREE\tids\.txt:4/);
});

test('общие слова пропускаются и считаются', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'notes.txt', 'Покупка\nПеревод на свой\nKaspi Gold\nKZT debit credit\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, {
    a: 'Покупка',
    b: 'перевод на  свой', // регистр и двойной пробел не мешают
    c: 'Kaspi Gold',
    d: 'KZT',
    e: FAKE_NAME, // этого значения в репозитории нет
  });

  const r = run(golden, repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Пропущено как общие слова: 4 \(уникальных: 4\)/);
});

test('чистый репозиторий даёт код 0', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'index.js', 'console.log("привет");\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { n: FAKE_NAME, a: FAKE_AMOUNT_2, id: FAKE_ACCOUNT });

  const r = run(golden, repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Находок всего: 0/);
});

test('находка в имени файла: путь в выводе замаскирован', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, `export/${FAKE_NAME}.txt`, 'пусто\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { n: FAKE_NAME });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /имя\tWORKTREE\texport\/\*\*\*\.txt\t\[имя файла\]/);
  assert.ok(!r.out.includes(FAKE_NAME));
});

test('вывод не содержит ни одного искомого значения', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'leak.txt',
    [
      `имя: ${FAKE_NAME}`,
      `магазин: ${FAKE_NAME_2}`,
      `счёт: ${FAKE_ACCOUNT}`,
      `карта: ${FAKE_CARD}`,
      `hash: ${FAKE_HASH}`,
      'сумма: 1234,50 и 98 765,43 и 9876543',
    ].join('\n') + '\n',
  );
  writeFile(repo, `${FAKE_ACCOUNT}-выписка.txt`, 'x\n');
  commitAll(repo, 'init');

  const golden = writeGolden(root, {
    who: FAKE_NAME,
    shop: FAKE_NAME_2,
    account: FAKE_ACCOUNT,
    card: FAKE_CARD,
    hash: FAKE_HASH,
    amounts: [FAKE_AMOUNT, FAKE_AMOUNT_2],
  });

  const forbidden = [
    FAKE_NAME,
    FAKE_NAME.toLowerCase(),
    FAKE_NAME_2,
    FAKE_ACCOUNT,
    FAKE_CARD,
    FAKE_CARD.replace(/ /g, ''),
    FAKE_HASH,
    '1234.5',
    '1234,50',
    '1 234,50',
    '98765.43',
    '98 765,43',
    '9876543',
    '123450',
  ];

  const ok = run(golden, repo);
  assert.equal(ok.code, 1, ok.out);
  assert.ok(ok.out.length > 0);
  for (const v of forbidden) assert.ok(!ok.out.includes(v), `в выводе найдено искомое значение (${forbidden.indexOf(v)})`);

  // Некорректный JSON: сообщение SyntaxError содержит фрагмент файла, его печатать нельзя.
  const brokenGolden = writeGolden(root, `{"x": "${FAKE_NAME}", "y": ${FAKE_ACCOUNT}`);
  const bad = run(brokenGolden, repo);
  assert.equal(bad.code, 2, bad.out);
  for (const v of forbidden) assert.ok(!bad.out.includes(v), 'значение просочилось в сообщение об ошибке');
  assert.doesNotMatch(bad.out, /\n\s+at /, 'в выводе есть трассировка');
});

test('ошибки запуска дают код 2 и не печатают значений', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', 'x\n');
  commitAll(repo, 'init');

  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2);
  assert.equal(run(path.join(root, 'нет-такого.json'), repo).code, 2);

  const golden = writeGolden(root, { n: FAKE_NAME });
  assert.equal(run(golden, path.join(root, 'нет-репозитория')).code, 2);

  // Golden Dataset внутри репозитория запрещён.
  const inside = path.join(repo, 'golden.json');
  fs.writeFileSync(inside, JSON.stringify({ n: FAKE_NAME }));
  const r = run(inside, repo);
  assert.equal(r.code, 2, r.out);
  assert.ok(!r.out.includes(FAKE_NAME));
});

test('временный файл с шаблонами удаляется', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', `${FAKE_NAME}\n`);
  commitAll(repo, 'init');
  const golden = writeGolden(root, { n: FAKE_NAME });

  // Отдельный TMPDIR, чтобы убедиться, что после запуска в нём ничего не осталось.
  const tmpdir = path.join(root, 'tmp');
  fs.mkdirSync(tmpdir);
  const r = spawnSync(process.execPath, [SCRIPT, '--golden', golden, '--repo', repo], {
    encoding: 'utf8',
    env: { ...GIT_ENV, TMPDIR: tmpdir, TMP: tmpdir, TEMP: tmpdir },
  });
  assert.equal(r.status, 1);
  assert.deepEqual(fs.readdirSync(tmpdir), []);
});

// ---------------------------------------------------------------------------
// Пункт 1: бинарные файлы и UTF-16
// ---------------------------------------------------------------------------
const utf16le = (text, bom = false) =>
  Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, 'utf16le')]);
const utf16be = (text) => {
  const b = Buffer.from(text, 'utf16le');
  b.swap16();
  return Buffer.concat([Buffer.from([0xfe, 0xff]), b]);
};
// Бинарные данные с NUL, но не UTF-16 (мало нулей, выдуманное имя внутри).
const fakeBinary = () =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]),
    Buffer.from(FAKE_NAME),
    Buffer.alloc(200, 0xaa),
  ]);

test('UTF-16: файлы с BOM и без BOM декодируются и проверяются, в том числе в истории', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'report-ps.txt', utf16le(`дата;описание\r\nплатёж: ${FAKE_NAME}\r\n`, true));
  writeFile(repo, 'nobom.txt', utf16le(`date;description\r\nshop: ${FAKE_NAME_2}\r\n`));
  writeFile(repo, 'old-be.txt', utf16be(`дата\r\n${FAKE_NAME}\r\n`));
  const first = commitAll(repo, 'добавили файлы');
  fs.rmSync(path.join(repo, 'old-be.txt'));
  commitAll(repo, 'удалили old-be');
  const golden = writeGolden(root, { who: FAKE_NAME, shop: FAKE_NAME_2 });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /имя\tWORKTREE\treport-ps\.txt:2(\n|$)/);
  assert.match(r.out, /имя\tWORKTREE\tnobom\.txt:2(\n|$)/);
  assert.ok(r.out.includes(`имя\t${first.slice(0, 8)}\told-be.txt:2`), r.out);
  assert.ok(!r.out.includes(`WORKTREE\told-be.txt`), 'old-be.txt удалён из рабочей копии');
  assert.doesNotMatch(r.out, /Не проверено по содержимому/, 'UTF-16 проверены, непроверенных нет');
});

test('бинарный файл с NUL: попадает в «Не проверено по содержимому», итог не «находок нет»', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'README.md', 'чисто\n');
  writeFile(repo, 'data.bin', fakeBinary());
  commitAll(repo, 'init');
  const golden = writeGolden(root, { who: FAKE_NAME });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Не проверено по содержимому: 1 бинарных файлов/);
  assert.match(r.out, /WORKTREE\tdata\.bin(\n|$)/);
  assert.match(r.out, /Находок всего: 0/);
  assert.match(r.out, /Итог: находок нет, но 1 бинарных файлов не проверены по содержимому/);
  assert.doesNotMatch(r.out, /Итог: находок нет \(код 0\)/);
});

test('бинарный файл только в истории тоже перечисляется', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'README.md', 'чисто\n');
  writeFile(repo, 'img/old.bin', fakeBinary());
  const first = commitAll(repo, 'добавили');
  fs.rmSync(path.join(repo, 'img'), { recursive: true });
  commitAll(repo, 'удалили');
  const golden = writeGolden(root, { who: FAKE_NAME });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`${first.slice(0, 8)}\timg/old.bin`), r.out);
  assert.match(r.out, /Итог: находок нет, но 1 бинарных файлов не проверены по содержимому/);
});

// ---------------------------------------------------------------------------
// Пункт 2: сообщения коммитов, теги, авторы
// ---------------------------------------------------------------------------
function commitAs(repo, msg, authorName) {
  git(repo, 'add', '-A');
  const r = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg],
    { cwd: repo, env: { ...GIT_ENV, GIT_AUTHOR_NAME: authorName }, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, 'git commit завершился с ошибкой');
  return git(repo, 'rev-parse', 'HEAD');
}

test('сообщения коммитов, аннотированные теги и авторы проверяются по шаблонам', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', 'чисто\n');
  const c1 = commitAs(repo, `импорт: ${FAKE_NAME}, сумма 1234,50`, 'Test');
  writeFile(repo, 'b.txt', 'тоже чисто\n');
  const c2 = commitAs(repo, 'правка без значений', FAKE_NAME_2);
  git(repo, 'tag', '-a', 'v1', '-m', `релиз для ${FAKE_NAME_2}`);
  const tagObj = git(repo, 'rev-parse', 'v1');
  const golden = writeGolden(root, { who: FAKE_NAME, sum: FAKE_AMOUNT, shop: FAKE_NAME_2 });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`имя\t${c1.slice(0, 8)}\t[сообщение]`), r.out);
  assert.ok(r.out.includes(`сумма\t${c1.slice(0, 8)}\t[сообщение]`), r.out);
  assert.ok(r.out.includes(`имя\t${c2.slice(0, 8)}\t[автор]`), r.out);
  assert.ok(r.out.includes(`имя\t${tagObj.slice(0, 8)}\t[сообщение]`), r.out);
  assert.ok(!r.out.includes(`${c2.slice(0, 8)}\t[сообщение]`), 'сообщение второго коммита чистое');
  assert.match(r.out, /рабочая копия 0, история 0, в именах файлов 0, в сообщениях и у авторов [1-9]/);
});

// ---------------------------------------------------------------------------
// Пункт 3: суммы строкой с валютой
// ---------------------------------------------------------------------------
test('суммы строкой с валютой и минусом U+2212 разбираются как суммы', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'sums.txt', 'итого 1234.50 тг\nещё 1 234,50\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, {
    a: '1\u00a0234,50\u00a0₸',
    b: '\u22121 234,50 KZT',
    c: '+1234.50 ₸',
  });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /сумма\tWORKTREE\tsums\.txt:1(\n|$)/);
  assert.match(r.out, /сумма\tWORKTREE\tsums\.txt:2(\n|$)/);
  assert.match(r.out, /Шаблонов: имя 0, сумма [1-9]/, 'значения не должны стать именами');
});

test('строка с кодом валюты внутри слова не принимается за сумму', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', 'RUBIN 12345\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { a: 'RUBIN 12345' }); // обрабатывается как раньше: имя

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /имя\tWORKTREE\ta\.txt:1(\n|$)/);
  assert.match(r.out, /Шаблонов: имя [1-9], сумма 0/);
});

// ---------------------------------------------------------------------------
// Пункт 4: части составных имён
// ---------------------------------------------------------------------------
test('части составных имён: отдельное слово и любое число пробелов; флаг --no-name-parts', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'words.txt', 'Альфа\n');
  // 1: двойной пробел + неразрывный; 2: табуляция; 3: узкий неразрывный; 4: CRLF-строка
  writeFile(
    repo,
    'spaced.txt',
    'Тестовый  Получатель \u00a0 Альфа\nТестовый\tПолучатель\tАльфа\nТестовый\u202fПолучатель\u202fАльфа\nТестовый Получатель Альфа\r\n',
  );
  writeFile(repo, 'common.txt', 'Покупка\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { who: FAKE_NAME, other: 'Покупка Fantasticus' });

  const on = run(golden, repo);
  assert.equal(on.code, 1, on.out);
  assert.match(on.out, /имя\tWORKTREE\twords\.txt:1(\n|$)/);
  assert.match(on.out, /имя\tWORKTREE\tspaced\.txt:1(\n|$)/, on.out);
  assert.ok(!on.out.includes('common.txt'), 'общее слово «Покупка» не ищется отдельно');
  // тестовый, получатель, альфа, fantasticus; «покупка» - общее слово
  assert.match(on.out, /Добавлено шаблонов слов из составных имён: 4/);

  const off = run(golden, repo, ['--no-name-parts']);
  assert.equal(off.code, 1, off.out);
  // Без слов находит только полное имя: оно должно находиться при любых пробельных разделителях.
  for (const n of [1, 2, 3, 4]) {
    assert.match(off.out, new RegExp(`имя\\tWORKTREE\\tspaced\\.txt:${n}(\\n|$)`), `строка ${n} не найдена\n${off.out}`);
  }
  assert.ok(!off.out.includes('words.txt'), 'без слов одиночное «Альфа» не находится');
  assert.match(off.out, /Добавлено шаблонов слов из составных имён: 0/);
});

// ---------------------------------------------------------------------------
// Вывод по-прежнему не содержит искомых значений (со всеми новыми проверками)
// ---------------------------------------------------------------------------
test('новые проверки не печатают искомые значения', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'ps.txt', utf16le(`дата\r\n${FAKE_NAME}\r\n1234,50\r\n`, true));
  writeFile(repo, 'words.txt', 'Альфа и Получатель\n');
  writeFile(repo, `${FAKE_ACCOUNT}.bin`, fakeBinary());
  writeFile(repo, `export/${FAKE_NAME}.txt`, 'x\n');
  commitAs(repo, `импорт ${FAKE_NAME} на 1234,50 ${FAKE_ACCOUNT}`, FAKE_NAME_2);
  git(repo, 'tag', '-a', 'v1', '-m', `метка ${FAKE_NAME_2}`);
  const golden = writeGolden(root, {
    who: FAKE_NAME,
    shop: FAKE_NAME_2,
    account: FAKE_ACCOUNT,
    card: FAKE_CARD,
    hash: FAKE_HASH,
    a: '1 234,50 ₸',
    b: '\u22121 234,50 KZT',
    c: FAKE_AMOUNT_2,
  });

  const forbidden = [
    FAKE_NAME,
    FAKE_NAME_2,
    FAKE_ACCOUNT,
    FAKE_CARD,
    FAKE_CARD.replace(/ /g, ''),
    FAKE_HASH,
    'Тестовый',
    'Получатель',
    'Альфа',
    'Vymyshlennyj',
    'Magazin',
    'Bravo',
    '1234.50',
    '1234,50',
    '1 234,50',
    '98765.43',
    '98 765,43',
    '123450',
    '9876543',
  ];
  for (const extra of [[], ['--no-name-parts']]) {
    const r = run(golden, repo, extra);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /\[сообщение\]/);
    assert.match(r.out, /\[автор\]/);
    assert.match(r.out, /Не проверено по содержимому: 1 бинарных файлов/);
    assert.match(r.out, /\*\*\*\.bin/, 'путь бинарного файла замаскирован');
    const low = r.out.toLowerCase();
    for (const v of forbidden) assert.ok(!low.includes(v.toLowerCase()), `в выводе найдено искомое значение (${forbidden.indexOf(v)})`);
    assert.doesNotMatch(r.out, /\n\s+at /);
  }
});

// ---------------------------------------------------------------------------
// Круглые суммы и слова из метаданных датасета: пропускаются, но считаются
// ---------------------------------------------------------------------------
test('круглые суммы и слова метаданных пропускаются и считаются, нециклическая сумма находится', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'synthetic.txt',
    [
      'a 1000', //                1 круглая
      'b 10000.00', //            2 круглая
      'c 1 000 000', //           3 круглая
      'golden dataset source', // 4 метаданные
      'Operation category', //    5 метаданные
      'итого 1234.56', //         6 нециклическая сумма
      'ещё 1500', //              7 не круглая (1500): ищется
    ].join('\n') + '\n',
  );
  commitAll(repo, 'init');
  const golden = writeGolden(root, {
    meta: { name: 'Golden Dataset', origin: 'source', kind: 'statement' },
    rows: [{ op: 'Operation', cat: 'category', a: 1000, b: 10000, c: 100000, d: 1000000, e: 1234.56, f: 1500 }],
  });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  const hits = r.out.split('\n').filter((l) => l.startsWith('сумма\t') || l.startsWith('имя\t'));
  assert.deepEqual(
    hits.filter((l) => l.includes('WORKTREE')).sort(),
    ['сумма\tWORKTREE\tsynthetic.txt:6', 'сумма\tWORKTREE\tsynthetic.txt:7'],
    r.out,
  );
  // Круглые: 1000, 10000, 100000, 1000000 -> 4; общие слова: Golden Dataset, source, statement, Operation, category -> 5.
  assert.match(r.out, /Пропущено как круглые суммы: 4 \(уникальных: 4\)/);
  assert.match(r.out, /Пропущено как общие слова: 5 \(уникальных: 5\)/);
  // Счётчики идут в самом конце вывода.
  const tail = r.out.trim().split('\n').slice(-2);
  assert.match(tail[0], /^Пропущено как круглые суммы: 4/);
  assert.match(tail[1], /^Пропущено как общие слова: 5/);
  // Пропущенные значения в вывод не попадают.
  for (const v of ['10000.00', '1 000 000', '1000000', '1234.56', '1500']) assert.ok(!r.out.includes(v), `в выводе значение (${v})`);
});

test('только круглые суммы и слова метаданных: находок нет, код 0, счётчики показаны', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', '1000 10000 100000 1000000 golden dataset source statement\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { a: 1000, b: 10000, c: 100000, d: 1000000, e: 'Golden', f: 'Dataset', g: 'Source', h: 'Statement' });

  const r = run(golden, repo);
  // Все значения пропущены: искать нечего, сканер сообщает об этом ошибкой запуска, а не «чисто».
  assert.equal(r.code, 2, r.out);
  assert.ok(!r.out.includes('находок нет'), 'пустой набор шаблонов не должен выглядеть как «чисто»');
  // Счётчики пропущенного видны и в этом случае (только числа): 4 круглые суммы, 4 общих слова.
  assert.match(r.out, /круглых сумм 4, общих слов 4/);
});

test('круглые суммы пропускаются рядом с реальным значением: чистый репозиторий даёт код 0 и счётчики', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', '1000 1000000 golden dataset\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { a: 1000, b: 1000000, c: 'Golden Dataset', d: FAKE_AMOUNT_2 });

  const r = run(golden, repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Находок всего: 0/);
  assert.match(r.out, /Пропущено как круглые суммы: 2 \(уникальных: 2\)/);
  assert.match(r.out, /Пропущено как общие слова: 1 \(уникальных: 1\)/);
});

// ---------------------------------------------------------------------------
// Условия, похожие на Windows: CRLF, core.autocrlf=true, путь с пробелами и кириллицей
// ---------------------------------------------------------------------------
test('CRLF, core.autocrlf=true и путь с пробелами и кириллицей не мешают находкам', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-leaks-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(root, 'папка с пробелом', 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', 'true');
  git(repo, 'config', 'core.safecrlf', 'false');

  writeFile(repo, 'crlf.txt', `первая\r\nТестовый  Получатель \u00a0 Альфа\r\nАльфа\r\nсумма 1234,50\r\n`);
  commitAll(repo, 'init');
  const golden = writeGolden(root, { who: FAKE_NAME, sum: FAKE_AMOUNT });

  for (const extra of [[], ['--no-name-parts']]) {
    const r = run(golden, repo, extra);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /имя\tWORKTREE\tcrlf\.txt:2(\n|$)/, r.out);
    assert.match(r.out, /сумма\tWORKTREE\tcrlf\.txt:4(\n|$)/, r.out);
    assert.ok(!r.out.includes('\r'), 'в выводе не должно быть символов CR');
  }
});

// ---------------------------------------------------------------------------
// Доработка сканера: даты, служебные фразы банка, суммы без хвостового нуля, реквизиты
// Все значения выдуманные. Счета ниже не проходят контрольную сумму IBAN (mod 97), то есть
// реальными быть не могут.
// ---------------------------------------------------------------------------
const INVENTED_ACCOUNT = 'KZ917A3B2C5D8E1F4G6H';
const INVENTED_ACCOUNT_SPACED = 'KZ91 7A3B 2C5D 8E1F 4G6H';
const INVENTED_ACCOUNT_2 = 'KZ75ABCD1234EFGH5678';
const INVENTED_REF = '1357924680';
const INVENTED_REF_2 = '1357924681';

const hitLines = (out, cat) => out.split('\n').filter((l) => l.startsWith(`${cat}\t`));

test('даты ГГГГ-ММ-ДД из Golden не считаются идентификаторами', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'dates.txt',
    ['2000-01-01 выписка', 'на 2000-01-15 пусто', `платёж: ${FAKE_NAME_2}`, 'номер 1234-56-78'].join('\n') + '\n',
  );
  commitAll(repo, 'init');
  const golden = writeGolden(root, {
    d1: '2000-01-01',
    d2: '2000-01-15',
    shop: FAKE_NAME_2,
    notDate: '1234-56-78', // месяц 56: не дата, остаётся идентификатором
  });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(
    r.out.split('\n').filter((l) => l.includes('WORKTREE\tdates.txt')).sort(),
    ['идентификатор\tWORKTREE\tdates.txt:4', 'имя\tWORKTREE\tdates.txt:3'],
    r.out,
  );
  assert.match(r.out, /Пропущено как даты ГГГГ-ММ-ДД: 2 \(уникальных: 2\)/);
  assert.ok(!r.out.includes('2000-01'), 'даты не должны попадать в вывод');
});

test('только даты в Golden: искать нечего, код 2, число дат показано', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'a.txt', '2000-01-01\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { a: '2000-01-01', b: '2000-02-02' });

  const r = run(golden, repo);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /дат 2/);
});

test('служебные фразы банка не имена: ни целиком, ни по словам; «ё» и «е» равны', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'phrases.txt',
    [
      'Перевод на свой', //                    1
      'С карты другого банка', //              2
      'Аппарат самообслуживания', //           3
      'Билет Avtobys. Оплата проезда', //      4
      'Оплата Kaspi Red счет', //              5
      'Оплата Kaspi Кредита счет', //          6
      'Оплата Kaspi Red счёт', //              7 вариант с «ё»
      'Vymyshlennyj', //                       8 единственное настоящее слово
    ].join('\n') + '\n',
  );
  commitAll(repo, 'init');
  const golden = writeGolden(root, {
    a: 'Перевод на свой',
    b: 'С карты другого банка',
    c: 'Аппарат самообслуживания',
    d: 'Билет Avtobys. Оплата проезда',
    e: 'Оплата Kaspi Red счет',
    f: 'Оплата Kaspi Кредита счет',
    g: 'Оплата Kaspi Red счёт', // та же фраза через «ё»
    // Фраза внутри составного значения: её слова отдельно не ищутся, выдуманное слово ищется.
    h: 'Аппарат самообслуживания Vymyshlennyj',
  });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(
    r.out.split('\n').filter((l) => l.includes('WORKTREE')),
    ['имя\tWORKTREE\tphrases.txt:8'],
    r.out,
  );
  assert.match(r.out, /Пропущено как общие слова: 7 \(уникальных: 6\)/);
  assert.match(r.out, /Добавлено шаблонов слов из составных имён: 1\n/);
});

test('сумма 123.40 находится также как 123.4 и 12340', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'sums.txt',
    [
      'a 123.40', //               1
      'b 123,40', //               2
      'c 123.4', //                3
      'd 123,4', //                4
      'e 12340', //                5
      'f 123.45 и 12341 и 1234', // 6 не должно сработать
    ].join('\n') + '\n',
  );
  commitAll(repo, 'init');

  for (const data of [{ s: 123.4 }, { s: '123.40' }, { s: '123,40 ₸' }]) {
    const golden = writeGolden(root, data);
    const r = run(golden, repo);
    assert.equal(r.code, 1, r.out);
    for (let n = 1; n <= 5; n++) {
      assert.match(r.out, new RegExp(`сумма\\tWORKTREE\\tsums\\.txt:${n}(\\n|$)`), `строка ${n} не найдена\n${r.out}`);
    }
    assert.doesNotMatch(r.out, /sums\.txt:6(\n|$)/);
    for (const v of ['123.40', '123.4', '123,40', '12340']) assert.ok(!r.out.includes(v), `в выводе значение ${v}`);
  }
});

test('короткая сумма 12.30 не даёт шаблонов 12.3 и 1230', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'v.txt', 'версия 12.3\nгод 1230\n');
  commitAll(repo, 'init');
  const golden = writeGolden(root, { s: 12.3 });

  const r = run(golden, repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Находок всего: 0/);
});

test('реквизиты: счёт KZ из 20 знаков и «Справка №» находятся без Golden; выдуманные пропускаются', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(
    repo,
    'req.txt',
    [
      `счёт ${INVENTED_ACCOUNT}`, //                  1 находка
      `счёт ${INVENTED_ACCOUNT_SPACED} закрыт`, //    2 находка: группы по 4 через пробел
      `счёт ${FAKE_ACCOUNT}`, //                      3 FAKE
      'счёт KZ000000000000000001', //                 4 нули
      'счёт KZ00TEST000000000009', //                 5 TEST
      `слитно ${INVENTED_ACCOUNT}0`, //               6 21 знак: не счёт из 20 знаков
      'валюта KZT 12345, KZ917A3B2C5D8E1F4G', //      7 18 знаков и код валюты
      `по Справке №${INVENTED_REF}`, //               8 находка
      `в справке № ${INVENTED_REF_2} указано`, //     9 находка: другой регистр и пробел
      'по Справке №0000000', //                      10 нули
      'по Справке №0000001', //                      11 нули и счётчик
      'по Справке №123TEST', //                      12 TEST
      'Справка о доходах', //                        13 без номера
    ].join('\n') + '\n',
  );
  commitAll(repo, 'init');
  const golden = writeGolden(root, { n: FAKE_NAME }); // реквизитов в Golden нет

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  // Те же четыре строки находятся и в рабочей копии, и в коммите; выдуманные нигде.
  const want = [1, 2, 8, 9];
  assert.deepEqual(
    hitLines(r.out, 'реквизит').filter((l) => l.includes('\tWORKTREE\t')).sort(),
    want.map((n) => `реквизит\tWORKTREE\treq.txt:${n}`).sort(),
    r.out,
  );
  assert.deepEqual(
    hitLines(r.out, 'реквизит').filter((l) => !l.includes('\tWORKTREE\t')).map((l) => l.split('\t')[2]).sort(),
    want.map((n) => `req.txt:${n}`).sort(),
    r.out,
  );
  assert.match(r.out, /реквизит: рабочая копия 4, история 4/);
  // Выдуманных значений шесть: три счёта и три номера справок.
  assert.match(r.out, /пропущено как выдуманные: уникальных 6/);
  for (const v of [INVENTED_ACCOUNT, INVENTED_ACCOUNT_SPACED, INVENTED_REF, INVENTED_REF_2]) {
    assert.ok(!r.out.toLowerCase().includes(v.toLowerCase()), 'реквизит просочился в вывод');
  }
});

test('реквизиты: история, UTF-16, сообщение коммита и имя файла; значения в выводе не печатаются', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'hist/old.txt', `счёт ${INVENTED_ACCOUNT}\n`);
  writeFile(repo, 'README.md', 'чисто\n');
  const first = commitAll(repo, 'добавили');
  fs.rmSync(path.join(repo, 'hist'), { recursive: true });
  commitAll(repo, 'удалили');

  writeFile(repo, 'u16.txt', utf16le(`дата\r\nпо Справке №${INVENTED_REF}\r\n`, true));
  writeFile(repo, `${INVENTED_ACCOUNT_2}.txt`, 'пусто\n');
  const msgCommit = commitAs(repo, `импорт ${INVENTED_ACCOUNT_2}`, 'Test');
  const golden = writeGolden(root, { n: FAKE_NAME });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`реквизит\t${first.slice(0, 8)}\thist/old.txt:1`), r.out);
  assert.match(r.out, /реквизит\tWORKTREE\tu16\.txt:2(\n|$)/);
  assert.ok(r.out.includes(`реквизит\t${msgCommit.slice(0, 8)}\t[сообщение]`), r.out);
  assert.match(r.out, /реквизит\tWORKTREE\t\*\*\*\.txt\t\[имя файла\]/);
  const low = r.out.toLowerCase();
  for (const v of [INVENTED_ACCOUNT, INVENTED_ACCOUNT_2, INVENTED_REF]) {
    assert.ok(!low.includes(v.toLowerCase()), 'реквизит просочился в вывод');
  }
});

test('счёт из Golden не дублируется как реквизит, второй счёт вне Golden находится', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'acc.txt', `первый ${INVENTED_ACCOUNT}\nвторой ${INVENTED_ACCOUNT_2}\n`);
  commitAll(repo, 'init');
  const golden = writeGolden(root, { account: INVENTED_ACCOUNT });

  const r = run(golden, repo);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(
    r.out.split('\n').filter((l) => l.includes('WORKTREE\tacc.txt')).sort(),
    ['идентификатор\tWORKTREE\tacc.txt:1', 'реквизит\tWORKTREE\tacc.txt:2'],
    r.out,
  );
});

test('только выдуманные реквизиты: находок нет, код 0', (t) => {
  const { root, repo } = makeSandbox(t);
  writeFile(repo, 'fake.txt', `${FAKE_ACCOUNT}\nKZ000000000000000002\nСправке №0000000\n`);
  commitAll(repo, 'init');
  const golden = writeGolden(root, { n: FAKE_NAME });

  const r = run(golden, repo);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Находок всего: 0/);
  assert.match(r.out, /пропущено как выдуманные: уникальных 3/);
});

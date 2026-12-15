
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mountImportSection
} from '../ui/import-section.js';

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.textContent = '';
    this.className = '';
    this.disabled = false;
    this.value = '';
    this.files = [];
    this.firstChild = null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    this.firstChild = this.children[0] || null;
    return child;
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  removeChild(child) {
    const index = this.children.indexOf(child);

    if (index >= 0) {
      this.children.splice(index, 1);
    }

    child.parentNode = null;
    this.firstChild = this.children[0] || null;

    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  addEventListener(name, callback) {
    (this.listeners[name] ||= []).push(callback);
  }

  removeEventListener(name, callback) {
    this.listeners[name] =
      (this.listeners[name] || []).filter(
        fn => fn !== callback
      );
  }

  dispatch(name, event = {}) {
    for (const callback of this.listeners[name] || []) {
      callback({
        target: this,
        ...event
      });
    }
  }

  querySelector(selector) {
    if (selector === 'input[type="file"]') {
      return this.find(
        node =>
          node.tagName === 'INPUT' &&
          node.type === 'file'
      );
    }

    return null;
  }

  find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) {
        return child;
      }

      const nested = child.find(predicate);

      if (nested) {
        return nested;
      }
    }

    return null;
  }

  get textContentDeep() {
    return (
      this.textContent +
      this.children
        .map(child => child.textContentDeep)
        .join('')
    );
  }
}

function fixture() {
  const root = new FakeElement('main');

  const meta = new FakeElement('meta');

  meta.setAttribute(
    'content',
    '/assets/pdf.worker.min.js'
  );

  const documentRef = {
    createElement: tag => new FakeElement(tag),

    querySelector: selector => {
      if (selector === 'meta[name="pdfjs-worker"]') {
        return meta;
      }

      return null;
    }
  };

  return {
    root,
    documentRef
  };
}

const previewData = {
  info: {
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    closingBalance: '1250.00'
  },

  drafts: [
    {
      draftId: 'd-001',

      tx: {
        date: '2026-11-03',
        amountMinor: 25000,
        direction: 'Credit',
        type: 'Transfer',
        description: 'Синтетическое поступление'
      },

      check: {
        status: 'Pending'
      }
    },

    {
      draftId: 'd-002',

      tx: {
        date: '2026-11-04',
        amountMinor: 4800,
        direction: 'Debit',
        type: 'Purchase',
        description: 'Синтетическая покупка'
      },

      check: {
        status: 'Review'
      }
    }
  ],

  rejected: [
    {
      index: 8,
      error: 'Не распознана синтетическая строка'
    }
  ],

  report: {
    canAutoComplete: false,

    checks: [
      {
        message: 'Есть строка, требующая проверки.'
      }
    ],

    totals: {
      count: 2,
      credit: 25000,
      debit: 4800,
      calculatedClosing: 145200,
      balanceMismatch: true
    }
  },

  duplicates: [
    {
      draftId: 'd-002',

      matchDetails: {
        withinImport: true
      },

      decision: null
    }
  ]
};

function findButton(root, text) {
  return root.find(
    node =>
      node.tagName === 'BUTTON' &&
      node.textContent === text
  );
}

// Тест 1. Создание интерфейса

test(
  'renders file picker and keeps write actions disabled',
  () => {
    const { root, documentRef } = fixture();

    const api = mountImportSection({
      root,
      documentRef,

      readPdf: async () => ({
        pages: []
      }),

      buildPreview: () => previewData,

      formatMinor: value => String(value) + ' ₸'
    });

    const input = root.find(
      node => node.tagName === 'INPUT'
    );

    assert.equal(input.type, 'file');

    assert.equal(
      input.accept,
      'application/pdf,.pdf'
    );

    assert.equal(
      findButton(root, 'Записать в таблицу').disabled,
      true
    );

    assert.equal(
      findButton(root, 'Сохранить черновик'),
      null,
      'неработающих кнопок на экране нет'
    );

    assert.match(
      root.textContentDeep,
      /Перетащите PDF сюда/
    );

    api.destroy();

    assert.equal(root.children.length, 0);
  }
);

// Тест 2. Чтение PDF и формирование предпросмотра

test(
  'reads selected PDF, builds and renders synthetic preview',
  async () => {
    const { root, documentRef } = fixture();

    let receivedWorker = null;
    let receivedFile = null;

    const api = mountImportSection({
      root,
      documentRef,

      readPdf: async (file, options) => {
        receivedFile = file;
        receivedWorker = options.workerSrc;

        return {
          pages: [
            {
              text: 'synthetic page'
            }
          ],

          fileSize: 10,
          fileHash: 'synthetic-hash'
        };
      },

      buildPreview: pages => {
        assert.equal(
          pages[0].text,
          'synthetic page'
        );

        return previewData;
      },

      formatMinor: value => value + ' ₸'
    });

    const input = root.find(
      node => node.tagName === 'INPUT'
    );

    const file = {
      name: 'synthetic-statement.pdf',
      size: 1024,
      type: 'application/pdf'
    };

    input.dispatch('change', {
      target: {
        files: [file]
      }
    });

    await new Promise(resolve => setImmediate(resolve));

    assert.equal(receivedFile, file);

    assert.equal(
      receivedWorker,
      '/assets/pdf.worker.min.js'
    );

    assert.match(
      root.textContentDeep,
      /01\.11\.2026 — 30\.11\.2026/
    );

    assert.match(
      root.textContentDeep,
      /Синтетическая покупка/
    );

    assert.match(
      root.textContentDeep,
      /Возможные дубликаты/
    );

    assert.match(
      root.textContentDeep,
      /Нераспознанные строки/
    );

    assert.match(
      root.textContentDeep,
      /Предпросмотр готов/
    );

    assert.equal(
      findButton(root, 'Записать в таблицу').disabled,
      true
    );

    assert.equal(
      findButton(root, 'Сохранить черновик'),
      null,
      'неработающих кнопок на экране нет'
    );

    api.destroy();
  }
);

// Тест 3. Ошибка PDF

test(
  'shows the Russian error message from PdfReadError-compatible errors',
  async () => {
    const { root, documentRef } = fixture();

    const api = mountImportSection({
      root,
      documentRef,

      readPdf: async () => {
        throw Object.assign(
          new Error('Файл защищён паролем.'),
          {
            code: 'PASSWORD'
          }
        );
      },

      buildPreview: () => {
        throw new Error('must not run');
      }
    });

    const input = root.find(
      node => node.tagName === 'INPUT'
    );

    input.dispatch('change', {
      target: {
        files: [
          {
            name: 'locked.pdf',
            size: 20
          }
        ]
      }
    });

    await new Promise(resolve => setImmediate(resolve));

    assert.match(
      root.textContentDeep,
      /Файл защищён паролем\./
    );

    api.destroy();
  }
);

// Тест 4. Уничтожение модуля при незавершённом чтении

test(
  'destroy detaches the change listener and ignores pending completion',
  async () => {
    const { root, documentRef } = fixture();

    let resolveRead;

    const readPromise = new Promise(resolve => {
      resolveRead = resolve;
    });

    const api = mountImportSection({
      root,
      documentRef,

      readPdf: () => readPromise,

      buildPreview: () => previewData
    });

    const input = root.find(
      node => node.tagName === 'INPUT'
    );

    input.dispatch('change', {
      target: {
        files: [
          {
            name: 'late.pdf',
            size: 12
          }
        ]
      }
    });

    api.destroy();

    resolveRead({
      pages: []
    });

    await new Promise(resolve => setImmediate(resolve));

    assert.equal(root.children.length, 0);

    assert.equal(
      (input.listeners.change || []).length,
      0
    );
  }
);


function passingPreview(overrides = {}) {
  return {
    info: {
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
      closingBalance: '0.00',
      bank: 'Kaspi'
    },
    drafts: [{
      draftId: 'synthetic-1',
      tx: {
        date: '2026-11-03',
        amountMinor: 12500,
        direction: 'Debit',
        description: 'Синтетическая операция'
      },
      check: { status: 'Pending' }
    }],
    rejected: [],
    duplicates: [],
    report: {
      canAutoComplete: true,
      checks: [],
      totals: {
        credit: 0,
        debit: 12500,
        calculatedClosing: 0,
        balanceMismatch: false
      }
    },
    ...overrides
  };
}

async function chooseSyntheticFile(root) {
  const input = root.find(node => node.tagName === 'INPUT');
  input.dispatch('change', {
    target: {
      files: [{
        name: 'synthetic.pdf',
        size: 2048,
        type: 'application/pdf'
      }]
    }
  });
  await new Promise(resolve => setImmediate(resolve));
}

test('enables confirmation only with callback and passed reconciliation', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    readPdf: async () => ({ pages: [], fileHash: 'synthetic-hash' }),
    buildPreview: () => passingPreview()
  });

  await chooseSyntheticFile(root);
  assert.equal(findButton(root, 'Записать в таблицу').disabled, true);
  api.destroy();
});

test('confirms the whole batch and displays confirmed result', async () => {
  const { root, documentRef } = fixture();
  let received = null;
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async payload => {
      received = payload;
      return {
        importStatus: 'Completed',
        importedCount: 1,
        duplicateCount: 0
      };
    },
    readPdf: async () => ({ pages: [], fileHash: 'synthetic-hash' }),
    buildPreview: () => passingPreview(),
    formatMinor: value => value + ' ₸'
  });

  await chooseSyntheticFile(root);
  const button = findButton(root, 'Записать в таблицу');
  assert.equal(button.disabled, false);
  button.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(received.fileInfo.name, 'synthetic.pdf');
  assert.equal(received.fileInfo.size, 2048);
  assert.equal(received.fileInfo.hash, 'synthetic-hash');
  assert.equal(received.preview.drafts.length, 1);
  assert.match(root.textContentDeep, /Импорт завершён/);
  assert.match(root.textContentDeep, /добавлено 1 операций/);
  api.destroy();
});

test('locks confirmation while write is pending and unlocks only after partial error', async () => {
  const { root, documentRef } = fixture();
  let rejectWrite;
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: () => new Promise((resolve, reject) => {
      rejectWrite = reject;
    }),
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview()
  });

  await chooseSyntheticFile(root);
  const button = findButton(root, 'Записать в таблицу');
  button.dispatch('click');
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /Записываем…/);

  const error = Object.assign(new Error('synthetic partial failure'), {
    code: 'PARTIAL'
  });
  rejectWrite(error);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(button.disabled, false);
  assert.match(root.textContentDeep, /Импорт выполнен не полностью/);
  api.destroy();
});

test('unknown write result is blocked pending reconciliation', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => {
      throw Object.assign(new Error('network timeout'), { code: 'UNKNOWN' });
    },
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview()
  });

  await chooseSyntheticFile(root);
  const button = findButton(root, 'Записать в таблицу');
  button.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(button.disabled, true);
  assert.match(root.textContentDeep, /Результат записи неизвестен/);
  api.destroy();
});

test('blocks automatic confirmation when reconciliation has rejected rows', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => {
      throw new Error('must not be called');
    },
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview({
      rejected: [{ index: 3, error: 'synthetic parse error' }]
    })
  });

  await chooseSyntheticFile(root);
  assert.equal(findButton(root, 'Записать в таблицу').disabled, true);
  api.destroy();
});

test('displays zero closing balance instead of an em dash', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => ({
      importStatus: 'Completed',
      importedCount: 1,
      duplicateCount: 0
    }),
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview(),
    formatMinor: value => value + ' ₸'
  });

  await chooseSyntheticFile(root);
  assert.match(root.textContentDeep, /0 ₸/);
  api.destroy();
});


test('shows warning completion without claiming a clean success', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => ({
      importStatus: 'CompletedWithWarnings',
      importedCount: 1,
      duplicateCount: 1
    }),
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview()
  });

  await chooseSyntheticFile(root);
  findButton(root, 'Записать в таблицу').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));

  assert.match(root.textContentDeep, /Импорт завершён с предупреждениями/);
  assert.match(root.textContentDeep, /Статус: Завершено с предупреждениями\./);
  assert.doesNotMatch(root.textContentDeep, /CompletedWithWarnings/);
  api.destroy();
});

test('does not enable confirmation if PDF hash is missing', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => {
      throw new Error('must not be called');
    },
    readPdf: async () => ({ pages: [] }),
    buildPreview: () => passingPreview()
  });

  await chooseSyntheticFile(root);
  assert.equal(findButton(root, 'Записать в таблицу').disabled, true);
  assert.match(root.textContentDeep, /хеш PDF не получен/);
  api.destroy();
});

test('conflict error blocks blind retry', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => {
      throw Object.assign(new Error('sensitive backend detail'), { code: 'CONFLICT' });
    },
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview()
  });

  await chooseSyntheticFile(root);
  const button = findButton(root, 'Записать в таблицу');
  button.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(button.disabled, true);
  assert.match(root.textContentDeep, /Обнаружен конфликт данных/);
  assert.doesNotMatch(root.textContentDeep, /sensitive backend detail/);
  api.destroy();
});

// ---- M2: повтор по error.recoverable, тексты ошибок и итогов ----

const SERVER_TEXT = 'SERVER-DETAIL ya29.secret';

async function confirmWith(onConfirm, previewOverrides = {}) {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm,
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview(previewOverrides)
  });
  await chooseSyntheticFile(root);
  const button = findButton(root, 'Записать в таблицу');
  button.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  return { root, api, button };
}

const failWith = (code, extra = {}) => async () => {
  throw Object.assign(new Error(SERVER_TEXT), { code }, extra);
};

test('M2: recoverable true разрешает повтор даже для CONFLICT', async () => {
  const { root, api, button } = await confirmWith(failWith('CONFLICT', { recoverable: true }));
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Повторить запись');
  assert.match(root.textContentDeep, /Обнаружен конфликт данных/);
  api.destroy();
});

test('M2: recoverable true разрешает повтор и для UNKNOWN; любое не-true значение поля запрещает', async () => {
  const allowed = await confirmWith(failWith('UNKNOWN', { recoverable: true }));
  assert.equal(allowed.button.disabled, false);
  allowed.api.destroy();
  for (const value of [false, null, 'true', 1]) {
    const { api, button } = await confirmWith(failWith('SESSION', { recoverable: value }));
    assert.equal(button.disabled, true, String(value));
    api.destroy();
  }
});

test('M2: без числового importedCount не пишется «Новых операций нет»', async () => {
  const { root, api } = await confirmWith(async () => ({ importStatus: 'Completed', duplicateCount: 0 }));
  assert.ok(!root.textContentDeep.includes('Новых операций нет'));
  api.destroy();
});

test('M2: recoverable false запрещает повтор даже для SESSION, PARTIAL, FAILED, BLOCKED', async () => {
  for (const code of ['SESSION', 'PARTIAL', 'FAILED', 'BLOCKED']) {
    const { api, button } = await confirmWith(failWith(code, { recoverable: false }));
    assert.equal(button.disabled, true, code);
    api.destroy();
  }
});

test('M2: без поля recoverable действует прежнее правило по коду', async () => {
  for (const [code, allowed] of [
    ['SESSION', true], ['PARTIAL', true], ['FAILED', true], ['BLOCKED', true],
    ['UNKNOWN', false], ['CONFLICT', false]
  ]) {
    const { api, button } = await confirmWith(failWith(code));
    assert.equal(button.disabled, !allowed, code);
    api.destroy();
  }
});

test('M2: CONFLICT и PARTIAL просят перезагрузить страницу и загрузить тот же файл; UNKNOWN просит сверить таблицу', async () => {
  for (const code of ['CONFLICT', 'PARTIAL']) {
    const { root, api } = await confirmWith(failWith(code));
    assert.ok(root.textContentDeep.includes('Перезагрузите страницу и загрузите тот же файл заново.'), code);
    api.destroy();
  }
  const { root, api } = await confirmWith(failWith('UNKNOWN'));
  assert.ok(root.textContentDeep.includes('Не повторяйте импорт'));
  assert.ok(root.textContentDeep.includes('сверьте таблицу (листы ImportLog и Transactions)'));
  api.destroy();
});

test('M2: текст ошибки сервера не показывается ни для одного кода', async () => {
  for (const code of ['SESSION', 'PARTIAL', 'UNKNOWN', 'CONFLICT', 'BLOCKED', 'FAILED', 'SOMETHING_ELSE']) {
    const { root, api } = await confirmWith(failWith(code));
    assert.ok(!root.textContentDeep.includes(SERVER_TEXT), code);
    api.destroy();
  }
});

test('M2: importedCount 0 — «Новых операций нет», счётчик дубликатов виден, «0 операций» не пишется', async () => {
  const { root, api } = await confirmWith(async () => ({
    importStatus: 'Completed', importedCount: 0, duplicateCount: 3
  }));
  const text = root.textContentDeep;
  assert.ok(text.includes('Новых операций нет: все операции из файла уже есть в таблице'));
  assert.match(text, /уже были в таблице и не записаны повторно — 3/);
  assert.doesNotMatch(text, /записано возможных дубликатов/);
  assert.doesNotMatch(text, /добавлено 0|записано 0/);
  api.destroy();
});

test('M2: alreadyCompleted — «Этот файл уже был импортирован», счётчики из результата', async () => {
  const { root, api } = await confirmWith(async () => ({
    importStatus: 'Completed', importedCount: 7, duplicateCount: 2, alreadyCompleted: true
  }));
  const text = root.textContentDeep;
  assert.ok(text.includes('Этот файл уже был импортирован. Повторная запись не выполнялась.'));
  assert.ok(text.includes('Операций в прошлом импорте: 7;'));
  assert.match(text, /уже были в таблице и не записаны повторно — 2/);
  assert.doesNotMatch(text, /добавлено 7/);
  api.destroy();
});

test('W8: возможные дубликаты (записаны) показываются отдельно от точных (не записаны)', async () => {
  const { root, api } = await confirmWith(async () => ({
    importStatus: 'CompletedWithWarnings', importedCount: 4, duplicateCount: 1, possibleDuplicateCount: 2
  }));
  const text = root.textContentDeep;
  assert.ok(text.includes('добавлено 4 операций'));
  assert.match(text, /уже были в таблице и не записаны повторно — 1/);
  assert.match(text, /записано возможных дубликатов \(та же дата и сумма\) — 2, решите по ним в разделе «Операции»/);
  api.destroy();
});

test('M2: расхождение остатка блокирует подтверждение и для банка с именем Freedom (ветки Freedom Bank нет)', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => { throw new Error('must not be called'); },
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => passingPreview({
      info: { periodStart: '2026-11-01', periodEnd: '2026-11-30', closingBalance: '0.00', bank: 'Freedom Bank' },
      report: { canAutoComplete: true, checks: [], totals: { credit: 0, debit: 12500, calculatedClosing: 0, balanceMismatch: true } }
    })
  });
  await chooseSyntheticFile(root);
  assert.equal(findButton(root, 'Записать в таблицу').disabled, true);
  assert.doesNotMatch(root.textContentDeep, /Freedom Bank/);
  assert.match(root.textContentDeep, /Расчётный остаток не совпадает/);
  api.destroy();
});

// ---- U1: разметка и тексты раздела по макету пары А ----

function collect(node, predicate, out = []) {
  for (const child of node.children) {
    if (predicate(child)) out.push(child);
    collect(child, predicate, out);
  }
  return out;
}

const byClassName = (root, name) => collect(root, node => node.className.split(' ').includes(name));
const byTag = (root, tag) => collect(root, node => node.tagName === tag.toUpperCase());

function draft(id, date, amountMinor, direction, type, status = 'Pending') {
  return { draftId: id, tx: { date, amountMinor, direction, type, description: 'Синтетика ' + id }, check: { status } };
}

async function mountWith(preview, extra = {}) {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => preview,
    formatMinor: value => value + ' ₸',
    ...extra
  });
  await chooseSyntheticFile(root);
  return { root, api };
}

test('до выбора файла — место для PDF и шаг «Файл»; правая карточка с записью скрыта', () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({ root, documentRef });
  const [picker] = byClassName(root, 'import-picker');
  assert.ok(picker.className.includes('drop'));
  assert.match(picker.textContentDeep, /Перетащите PDF сюда.*Kaspi Gold и Freedom Super Card: текстовый PDF, не скан\..*Выбрать PDF/);
  assert.equal(byClassName(root, 'import-write')[0].hidden, true);
  assert.deepEqual(byTag(root, 'li').map(li => [li.textContentDeep, li.getAttribute('aria-current')]), [['1Файл', 'step'], ['2Проверка', 'false'], ['3Запись', 'false']]);
  api.destroy();
});

test('после разбора: шаг «Проверка», плашка, карточка записи видна, выбор файла сжат; новый файл прячет прежний разбор', async () => {
  const { root, api } = await mountWith(passingPreview());
  const step = () => byTag(root, 'li').find(li => li.getAttribute('aria-current') === 'step')?.textContentDeep;
  assert.equal(step(), '2Проверка');
  assert.equal(byClassName(root, 'import-write')[0].hidden, false);
  assert.ok(!byClassName(root, 'import-picker')[0].className.includes('drop'));
  assert.ok(byClassName(root, 'pill').some(node => node.textContent === 'Прочитана' && !node.hidden));
  const input = root.find(node => node.tagName === 'INPUT');
  input.dispatch('change', { target: { files: [{ name: 'next.pdf', size: 1 }] } });
  assert.equal(byClassName(root, 'import-write')[0].hidden, true);
  assert.equal(byTag(root, 'table').length, 0);
  assert.equal(step(), '1Файл');
  api.destroy();
});

test('перетаскивание PDF запускает тот же разбор; переход браузера к файлу отменён', async () => {
  const { root, documentRef } = fixture();
  const read = [];
  const api = mountImportSection({ root, documentRef, readPdf: async (file) => { read.push(file.name); return { pages: [], fileHash: 'hash' }; }, buildPreview: () => passingPreview() });
  const [picker] = byClassName(root, 'import-picker');
  let prevented = 0;
  const preventDefault = () => { prevented += 1; };
  picker.dispatch('dragover', { preventDefault });
  assert.ok(picker.className.includes('is-over'));
  picker.dispatch('drop', { preventDefault, dataTransfer: { files: [{ name: 'synthetic.pdf', size: 1 }] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prevented, 2);
  assert.ok(!picker.className.includes('is-over'));
  assert.deepEqual(read, ['synthetic.pdf']);
  assert.match(root.textContentDeep, /Предпросмотр готов/);
  api.destroy();
});

test('U1: сводка — имя файла у кнопки, «Период» в ДД.ММ.ГГГГ, одно уведомление «Предпросмотр готов», итоги со знаками', async () => {
  const preview = passingPreview({
    report: { canAutoComplete: true, checks: [], totals: { credit: 25000, debit: 12500, calculatedClosing: 0, balanceMismatch: false } }
  });
  const { root, api } = await mountWith(preview);
  const kv = byClassName(byClassName(root, 'import-summary')[0], 'kv').map(node => node.textContentDeep);
  assert.deepEqual(kv, ['Период01.11.2026 — 30.11.2026']);
  assert.match(byClassName(root, 'import-file-meta')[0].textContent, /^synthetic\.pdf · /);
  const notices = byClassName(root, 'import-checks');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].className, 'notice import-checks');
  assert.match(notices[0].textContentDeep, /^Предпросмотр готовРаспознано 1 операций, нераспознанных строк нет\. Сверка с итогами выписки совпала\. Пока ничего не записано в Google Таблицу\.$/);
  const stats = byClassName(root, 'stats')[0].children.map(node => node.textContentDeep);
  assert.deepEqual(stats, ['Поступления+ 25000 ₸', 'Списания− 12500 ₸', 'Операции1']);
  assert.doesNotMatch(root.textContentDeep, /Сводка выписки|Результаты проверки|Обязательные проверки пройдены/);
  const status = collect(root, node => node.getAttribute('role') === 'status')[0];
  assert.equal(status.className, 'sr-only', 'итог разбора на экране один — в уведомлении; строка состояния только для диктора');
  assert.match(status.textContent, /^Предпросмотр готов: 1 операций/);
  api.destroy();
});

test('U1: пачка не готова — уведомление .notice.warning с причиной; расхождение остатка и сообщения проверок внутри', async () => {
  const { root, api } = await mountWith(previewData, {});
  const [notice] = byClassName(root, 'import-checks');
  assert.equal(notice.className, 'notice warning import-checks');
  assert.match(notice.textContentDeep, /Выписку пока нельзя записать/);
  assert.match(notice.textContentDeep, /Расчётный остаток не совпадает с остатком в выписке\./);
  assert.match(notice.textContentDeep, /Есть строка, требующая проверки\./);
  api.destroy();
});

test('U1: таблица — колонки «Дата, Описание, Тип, Сумма, Статус», caption, дата ДД.ММ.ГГГГ, тип по-русски, сумма со знаком, статус в .pill', async () => {
  const preview = passingPreview({
    drafts: [draft('a', '2026-11-02', 420000, 'Debit', 'Expense'), draft('b', '2026-11-03', 2500000, 'Credit', 'Income', 'Review'), draft('c', '2026-11-04', 100, 'Debit', 'Mystery')]
  });
  const { root, api } = await mountWith(preview);
  const [table] = byTag(root, 'table');
  assert.equal(byTag(table, 'caption')[0].textContent, 'Предпросмотр операций из PDF');
  assert.equal(byTag(table, 'caption')[0].className, 'sr-only');
  assert.deepEqual(byTag(table, 'th').map(th => th.textContent), ['Дата', 'Описание', 'Тип', 'Сумма', 'Статус']);
  const rows = byTag(byTag(table, 'tbody')[0], 'tr');
  const cells = rows.map(row => row.children.map(td => td.textContentDeep));
  assert.deepEqual(cells[0], ['02.11.2026', 'Синтетика a', 'Расход', '− 420000 ₸', 'Ожидает подтверждения']);
  assert.deepEqual(cells[1], ['03.11.2026', 'Синтетика b', 'Доход', '+ 2500000 ₸', 'Требует внимания']);
  assert.equal(cells[2][2], 'Mystery', 'неизвестный тип показывается как есть');
  assert.equal(byTag(rows[0], 'span')[0].className, 'pill');
  assert.equal(byTag(rows[1], 'span')[0].className, 'pill warn');
  assert.doesNotMatch(root.textContentDeep, /Направление|Поступление|Списание(?!я)/);
  api.destroy();
});

test('U1: дубликат внутри выписки — строка .dup, .pill warn «Возможный дубликат», «Похоже на операцию от …»; текста про «Не дубликат» нет', async () => {
  const preview = passingPreview({
    drafts: [draft('a', '2026-11-12', 360000, 'Debit', 'Expense'), draft('b', '2026-11-15', 360000, 'Debit', 'Expense')],
    duplicates: [{ draftId: 'b', matchDetails: { withinImport: true, otherDraftId: 'a' }, decision: null }]
  });
  const { root, api } = await mountWith(preview);
  const rows = byTag(byTag(root, 'tbody')[0], 'tr');
  assert.ok(rows[1].className.split(' ').includes('dup'));
  assert.ok(!rows[0].className.split(' ').includes('dup'));
  const statusCell = rows[1].children[4];
  assert.equal(statusCell.children[0].className, 'pill warn');
  assert.equal(statusCell.children[0].textContent, 'Возможный дубликат');
  assert.equal(statusCell.children[1].className, 'rel');
  assert.equal(statusCell.children[1].textContent, 'Похоже на операцию от 12.11.2026');
  const [warning] = byClassName(root, 'import-duplicates');
  assert.ok(warning.className.startsWith('notice warning'));
  assert.match(warning.textContentDeep, /^Возможные дубликаты — 1\. Так отмечены строки, которые приложение распознало как возможный повтор другой операции\./);
  assert.match(warning.textContentDeep, /Приложение только отмечает их: не удаляет и не решает за вас\.$/);
  assert.doesNotMatch(root.textContentDeep, /Не дубликат/);
  api.destroy();
});

test('U1: больше 5 строк — видны 5 (дубликаты и «Требует внимания» в первую очередь), подписи «Показаны 5 из N» и «Показать все N» / «Свернуть до 5»', async () => {
  const drafts = [];
  for (let i = 1; i <= 12; i++) drafts.push(draft('r' + i, '2026-11-' + String(i).padStart(2, '0'), 1000 * i, 'Debit', 'Expense', i === 9 ? 'Review' : 'Pending'));
  const preview = passingPreview({
    drafts,
    duplicates: [{ draftId: 'r11', matchDetails: { withinImport: true, otherDraftId: 'r1' } }]
  });
  const { root, api } = await mountWith(preview);
  const rows = byTag(byTag(root, 'tbody')[0], 'tr');
  assert.equal(rows.length, 12, 'все строки в разметке');
  const visible = rows.map((row, i) => row.className.split(' ').includes('more') ? null : i + 1).filter(Boolean);
  assert.deepEqual(visible, [1, 2, 3, 9, 11]);
  const [cap] = byClassName(root, 'cap');
  assert.equal(cap.textContentDeep, 'Показаны 5 из 12 операций.все 12 операций.');
  const [toggle] = byClassName(root, 'more-input');
  assert.equal(toggle.type, 'checkbox');
  assert.equal(toggle.getAttribute('aria-controls'), 'import-preview-table');
  const [label] = byClassName(root, 'more-btn');
  assert.equal(label.getAttribute('for'), toggle.id);
  assert.equal(label.textContentDeep, 'Показать все 12 операцийСвернуть до 5 операций');
  api.destroy();
});

test('U1: 5 строк и меньше — без сворачивания', async () => {
  const drafts = [1, 2, 3, 4, 5].map(i => draft('s' + i, '2026-11-0' + i, 100, 'Debit', 'Expense'));
  const { root, api } = await mountWith(passingPreview({ drafts }));
  assert.equal(byClassName(root, 'more').length, 0);
  assert.equal(byClassName(root, 'cap-row').length, 0);
  api.destroy();
});

test('блок «Запись в таблицу» — счётчики, пояснение и одна кнопка внутри .confirm', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    onConfirm: async () => ({ importStatus: 'Completed', importedCount: 2, duplicateCount: 0 }),
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => previewData,
    formatMinor: value => value + ' ₸'
  });
  const [box] = byClassName(root, 'confirm');
  assert.equal(byTag(box, 'h3')[0].textContent, 'Запись в таблицу');
  const counts = () => byClassName(box, 'kv').map(node => node.textContentDeep);
  assert.deepEqual(counts(), ['Операций в выписке—', 'Похожи на другую операцию выписки—', 'Предупреждений—']);
  assert.match(box.textContentDeep, /Выписка записывается целиком\. Операции, которые уже есть в таблице, приложение пропустит\./);
  const buttons = byTag(byClassName(box, 'actions')[0], 'button').map(button => button.textContent);
  assert.deepEqual(buttons, ['Записать в таблицу']);
  await chooseSyntheticFile(root);
  // в previewData: 2 операции, 1 дубликат; вторая строка — дубликат, «Требует внимания» без дубликата нет
  assert.deepEqual(counts(), ['Операций в выписке2', 'Похожи на другую операцию выписки1', 'Предупреждений1']);
  assert.doesNotMatch(root.textContentDeep, /Save draft|Подтвердить импорт/);
  api.destroy();
});

test('U1: результат записи — карточка сразу под кнопками; «Запись завершена» и ссылка «Открыть операции» на #operations', async () => {
  let finish;
  const { root, api, button } = await confirmWith(() => new Promise(resolve => { finish = resolve; }));
  const [box] = byClassName(root, 'confirm');
  const result = box.children[box.children.length - 1];
  assert.ok(result.className.split(' ').includes('import-result'));
  assert.equal(result.getAttribute('role'), 'status');
  assert.equal(byTag(result, 'h3')[0].textContent, 'Запись выполняется…');
  assert.match(result.textContentDeep, /Не закрывайте страницу до окончания записи\./);
  assert.equal(button.disabled, true);
  finish({ importStatus: 'Completed', importedCount: 1, duplicateCount: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.className, 'st ok import-result');
  assert.equal(byClassName(result, 'tag')[0].textContent, 'Запись завершена');
  assert.equal(byTag(result, 'h3')[0].textContent, 'Запись завершена');
  assert.match(result.textContentDeep, /Импорт завершён: добавлено 1 операций/);
  const [link] = byTag(result, 'a');
  assert.equal(link.textContent, 'Открыть операции');
  assert.equal(link.getAttribute('href'), '#operations');
  const rows = byClassName(root, 'import-preview')[1];
  assert.equal(rows.hidden, true, 'после записи список операций убран');
  assert.equal(byClassName(root, 'import-rows').length, 0);
  api.destroy();
});

test('U1: итог с предупреждениями — свой заголовок; повтор того же файла без заголовка «Запись завершена»; ошибка — .st err на том же месте', async () => {
  const warn = await confirmWith(async () => ({ importStatus: 'CompletedWithWarnings', importedCount: 1, duplicateCount: 1 }));
  const [warnBox] = byClassName(warn.root, 'import-result');
  assert.equal(warnBox.className, 'st wn import-result');
  assert.equal(byTag(warnBox, 'h3')[0].textContent, 'Запись завершена с предупреждениями');
  warn.api.destroy();

  const again = await confirmWith(async () => ({ importStatus: 'Completed', importedCount: 3, duplicateCount: 0, alreadyCompleted: true }));
  const [againBox] = byClassName(again.root, 'import-result');
  assert.equal(byTag(againBox, 'h3').length, 0);
  assert.match(againBox.textContentDeep, /Этот файл уже был импортирован/);
  again.api.destroy();

  const failed = await confirmWith(failWith('PARTIAL'));
  const [errBox] = byClassName(failed.root, 'import-result');
  assert.equal(errBox.className, 'st err import-result');
  assert.match(errBox.textContentDeep, /Импорт выполнен не полностью/);
  assert.equal(byTag(errBox, 'a').length, 0);
  failed.api.destroy();
});

test('U1: новый файл очищает результат записи и счётчики', async () => {
  const { root, api } = await confirmWith(async () => ({ importStatus: 'Completed', importedCount: 1, duplicateCount: 0 }));
  assert.ok(byClassName(root, 'import-result')[0].children.length > 0);
  const input = root.find(node => node.tagName === 'INPUT');
  input.dispatch('change', { target: { files: [{ name: 'next.pdf', size: 1 }] } });
  const [result] = byClassName(root, 'import-result');
  assert.equal(result.children.length, 0);
  assert.equal(result.className, 'import-result');
  api.destroy();
});

test('U1: ошибка чтения файла — карточка ошибки и снова место для файла; уточнение только для кодов PdfReadError', async () => {
  const { root, documentRef } = fixture();
  const api = mountImportSection({
    root,
    documentRef,
    readPdf: async () => { throw Object.assign(new Error('PDF защищён паролем. Снимите защиту и загрузите файл снова.'), { code: 'PASSWORD' }); },
    buildPreview: () => previewData
  });
  await chooseSyntheticFile(root);
  const [card] = byClassName(root, 'st');
  assert.equal(card.className, 'st err');
  assert.equal(byClassName(card, 'tag')[0].textContent, 'Ошибка чтения файла');
  assert.equal(byTag(card, 'h3')[0].textContent, 'Не удалось прочитать файл');
  assert.match(card.textContentDeep, /Файл пуст, не поддерживается, защищён паролем или является сканом\. Выберите текстовый PDF без пароля\./);
  assert.match(card.textContentDeep, /Снимите защиту/);
  assert.ok(byClassName(root, 'import-picker')[0].className.includes('drop'));
  assert.equal(byClassName(root, 'import-write')[0].hidden, true);
  const input = root.find(node => node.tagName === 'INPUT');
  assert.equal(input.id, 'import-pdf-file');
  api.destroy();

  const parse = fixture();
  const parseApi = mountImportSection({
    root: parse.root,
    documentRef: parse.documentRef,
    readPdf: async () => ({ pages: [], fileHash: 'hash' }),
    buildPreview: () => { throw Object.assign(new Error('строка выписки 12 345,00'), { code: 'FAILED' }); }
  });
  await chooseSyntheticFile(parse.root);
  assert.match(parse.root.textContentDeep, /Не удалось прочитать файл/);
  assert.doesNotMatch(parse.root.textContentDeep, /строка выписки/);
  parseApi.destroy();
});

test('U1: сумма без известного направления сохраняет свой знак; выделенных строк столько же, сколько всех — без сворачивания', async () => {
  const drafts = [];
  for (let i = 1; i <= 6; i++) drafts.push(draft('w' + i, '2026-11-0' + i, i === 1 ? -500 : 100, i === 1 ? '' : 'Debit', 'Expense', 'Review'));
  const { root, api } = await mountWith(passingPreview({ drafts }));
  const rows = byTag(byTag(root, 'tbody')[0], 'tr');
  assert.equal(rows[0].children[3].textContentDeep, '-500 ₸');
  assert.equal(byClassName(root, 'more').length, 0);
  assert.equal(byClassName(root, 'cap-row').length, 0);
  api.destroy();
});

// ---- M3: русские подписи статуса ----

test('M3: итог импорта показывает статус по-русски, английских кодов на экране нет', async () => {
  for (const [code, label, extra] of [
    ['Completed', 'Завершено', {}],
    ['CompletedWithWarnings', 'Завершено с предупреждениями', {}],
    ['Completed', 'Завершено', { importedCount: 0 }],
    ['Completed', 'Завершено', { alreadyCompleted: true }],
    ['CompletedWithWarnings', 'Завершено с предупреждениями', { alreadyCompleted: true }]
  ]) {
    const { root, api } = await confirmWith(async () => ({ importStatus: code, importedCount: 2, duplicateCount: 1, ...extra }));
    const text = root.textContentDeep;
    assert.ok(text.includes('Статус: ' + label + '.'), code + ' ' + JSON.stringify(extra));
    assert.doesNotMatch(text, /Completed|Processing|Failed/, code);
    api.destroy();
  }
});
// ---- W20: точный текст по причине ошибки, без текста сервера и значений ----

for (const [code, reason, recoverable, expected] of [
  ['UNKNOWN', 'UNKNOWN_WRITE_RESULT', false, /Связь с Google прервалась во время записи\. Ничего не исправляйте в таблице вручную: перезагрузите страницу и загрузите тот же файл — импорт продолжится с того же места\. \(код: UNKNOWN_WRITE_RESULT\)/],
  ['UNKNOWN', 'APPEND_VERIFICATION_UNKNOWN', false, /Связь с Google прервалась во время записи/],
  ['FAILED', 'SERVICE_UNAVAILABLE', true, /Сервис Google временно недоступен\. Повторите через минуту/],
  ['FAILED', 'NETWORK_TIMEOUT_OR_ERROR', true, /Нет связи с Google/],
  ['SESSION', 'ACCESS_DENIED', true, /Нет доступа к таблице\. Проверьте, что вы вошли тем аккаунтом Google/],
  ['FAILED', 'SPREADSHEET_NOT_FOUND', true, /Таблица не найдена\. Проверьте ID таблицы/],
  ['FAILED', 'RATE_LIMITED', true, /Google временно ограничил число запросов\. Подождите минуту/],
]) {
  test(`W20: ${reason} -> понятный текст и прежнее правило повтора`, async () => {
    const { root, api, button } = await confirmWith(failWith(code, { recoverable, cause: { code: reason } }));
    assert.match(root.textContentDeep, expected);
    assert.ok(!root.textContentDeep.includes(SERVER_TEXT));
    assert.equal(button.disabled, !recoverable);
    api.destroy();
  });
}

test('W20: неполная строка Transactions -> подсказка с номером строки и колонками, без повтора', async () => {
  const { root, api, button } = await confirmWith(failWith('BLOCKED', { recoverable: false, reason: 'INCOMPLETE_TRANSACTION_ROW', rowNumber: 94, columns: ['Comment'] }));
  assert.match(root.textContentDeep, /в листе Transactions есть неполная строка\. Очистите её целиком или заполните и повторите импорт\. \(код: INCOMPLETE_TRANSACTION_ROW, строка 94, заполнено: Comment\)/);
  assert.equal(button.disabled, true);
  api.destroy();
});

test('W20: BLOCKED без причины -> общий текст про данные, а не про подключение', async () => {
  const { root, api } = await confirmWith(failWith('BLOCKED', { recoverable: false }));
  assert.match(root.textContentDeep, /Импорт остановлен: в данных выписки или в таблице есть ошибка/);
  assert.doesNotMatch(root.textContentDeep, /Проверьте подключение/);
  api.destroy();
});

test('W20: UNKNOWN без технической причины (расхождение W7) сохраняет строгий текст «сначала сверьте таблицу»', async () => {
  const { root, api } = await confirmWith(failWith('UNKNOWN', { recoverable: false }));
  assert.match(root.textContentDeep, /Результат записи неизвестен\. Не повторяйте импорт: сначала сверьте таблицу/);
  api.destroy();
});

test('W20: неизвестная причина не подменяет общий текст', async () => {
  const { root, api } = await confirmWith(failWith('FAILED', { recoverable: true, cause: { code: 'SOMETHING_NEW' } }));
  assert.match(root.textContentDeep, /Не удалось выполнить импорт\. Результат записи не подтверждён\. \(код: SOMETHING_NEW\)/);
  api.destroy();
});

test('W20: неподходящее значение в ячейке -> текст с листом, строкой и колонкой, без повтора', async () => {
  const { root, api, button } = await confirmWith(failWith('BLOCKED', { recoverable: false, cause: { code: 'INVALID_SHEET_VALUE' }, sheetName: 'Transactions', rowNumber: 2, column: 'Amount' }));
  assert.match(root.textContentDeep, /в таблице есть ячейка с неподходящим значением .*Исправьте или очистите её и повторите импорт\. \(код: INVALID_SHEET_VALUE, лист Transactions, строка 2, колонка Amount\)/);
  assert.ok(!root.textContentDeep.includes(SERVER_TEXT));
  assert.equal(button.disabled, true);
  api.destroy();
});

test('W26: неожиданная ошибка без кода показывается фиксированным текстом, без error.message', async () => {
  for (const failure of [new Error(SERVER_TEXT), new TypeError(SERVER_TEXT), Object.assign(new Error(SERVER_TEXT), { code: 'NOT_A_KNOWN_CODE' })]) {
    const { root, api } = await confirmWith(async () => { throw failure; });
    assert.match(root.textContentDeep, /Не удалось выполнить импорт\. Результат записи не подтверждён\./);
    assert.ok(!root.textContentDeep.includes(SERVER_TEXT));
    assert.ok(!root.textContentDeep.includes('ya29'));
    api.destroy();
  }
});

test('W26: в суффикс кода попадают только имена; текст с пробелами, разметкой или данными отбрасывается', async () => {
  const { root, api } = await confirmWith(failWith('BLOCKED', {
    recoverable: false, reason: '<img src=x onerror=alert(1)>', sheetName: 'Transactions; DROP', column: 'Amount 100500', columns: ['Comment', '777 999 XYZ'],
  }));
  assert.match(root.textContentDeep, /Импорт остановлен: в данных выписки или в таблице есть ошибка/);
  for (const leaked of ['<img', 'onerror', 'DROP', '100500', '777 999', 'XYZ']) assert.ok(!root.textContentDeep.includes(leaked), leaked);
  api.destroy();
});

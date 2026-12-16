
import { readPdf as defaultReadPdf } from '../js/pdf-engine.js';
import { createIcon } from './icons.js';
import { mountRecentImports } from './recent-imports.js';
import {
  formatMinor,
  buildPreview as defaultBuildPreview
} from './import-page.js';

const ERROR_MESSAGES = {
  SESSION: 'Сессия Google истекла или недействительна. Войдите повторно.',
  PARTIAL: 'Импорт выполнен не полностью. Уже записанные данные сохранены. Перезагрузите страницу и загрузите тот же файл заново.',
  UNKNOWN: 'Результат записи неизвестен. Не повторяйте импорт: сначала сверьте таблицу (листы ImportLog и Transactions).',
  CONFLICT: 'Обнаружен конфликт данных. Запись остановлена. Перезагрузите страницу и загрузите тот же файл заново.',
  BLOCKED: 'Импорт остановлен: в данных выписки или в таблице есть ошибка. Повтор не поможет, пока её не исправить.',
  FAILED: 'Не удалось выполнить импорт. Результат записи не подтверждён.',
  // W13: другая вкладка этого браузера держит блокировку записи. Ничего не записано, повтор безопасен.
  IMPORT_IN_PROGRESS: 'В другой вкладке сейчас идёт запись импорта. Дождитесь её завершения и нажмите «Повторить запись».'
};

// W20: точный текст по технической причине (коду источника ошибки). Перекрывает общий текст кода.
// Каждый текст говорит, что случилось и что делать; значений ячеек в них нет.
const REASON_MESSAGES = {
  // Запрос записи ушёл, ответа нет (сеть или 5xx). После W15 повторная загрузка того же файла
  // находит уже записанные строки по ключам и продолжает импорт, ничего не дублируя.
  UNKNOWN_WRITE_RESULT: 'Связь с Google прервалась во время записи. Ничего не исправляйте в таблице вручную: перезагрузите страницу и загрузите тот же файл — импорт продолжится с того же места.',
  APPEND_VERIFICATION_UNKNOWN: 'Связь с Google прервалась во время записи. Ничего не исправляйте в таблице вручную: перезагрузите страницу и загрузите тот же файл — импорт продолжится с того же места.',
  IMPORT_LOG_VERIFICATION_UNKNOWN: 'Связь с Google прервалась во время записи. Ничего не исправляйте в таблице вручную: перезагрузите страницу и загрузите тот же файл — импорт продолжится с того же места.',
  SERVICE_UNAVAILABLE: 'Сервис Google временно недоступен. Повторите через минуту — уже записанное не задублируется.',
  NETWORK_TIMEOUT_OR_ERROR: 'Нет связи с Google: сеть недоступна или ответ не пришёл вовремя. Проверьте интернет и повторите — уже записанное не задублируется.',
  ACCESS_DENIED: 'Нет доступа к таблице. Проверьте, что вы вошли тем аккаунтом Google, у которого есть права на редактирование этой таблицы.',
  SPREADSHEET_NOT_FOUND: 'Таблица не найдена. Проверьте ID таблицы в настройках приложения.',
  RATE_LIMITED: 'Google временно ограничил число запросов. Подождите минуту и повторите — уже записанное не задублируется.',
  INCOMPLETE_TRANSACTION_ROW: 'Импорт остановлен: в листе Transactions есть неполная строка. Очистите её целиком или заполните и повторите импорт.',
  INVALID_SHEET_VALUE: 'Импорт остановлен: в таблице есть ячейка с неподходящим значением (например, текст в колонке суммы, даты или числа). Исправьте или очистите её и повторите импорт.'
};

// Подписи статусов строк предпросмотра — как в макете пары А.
const STATUS_LABELS = {
  Pending: 'Ожидает подтверждения',
  Review: 'Требует внимания'
};

// Подписи итоговых статусов импорта на экране. Сами коды в логике и в таблице не меняются.
const IMPORT_STATUS_LABELS = {
  Completed: 'Завершено',
  CompletedWithWarnings: 'Завершено с предупреждениями'
};

// Русские названия типов, как в списке «Операции». Неизвестный тип показывается как есть.
const TYPE_LABELS = {
  Expense: 'Расход',
  Income: 'Доход',
  Transfer: 'Перевод',
  Refund: 'Возврат',
  CashWithdrawal: 'Наличные',
  Investment: 'Инвестиция'
};

// Сколько строк предпросмотра видно до «Показать все».
const VISIBLE_ROWS = 5;

// Коды ошибок чтения PDF (js/pdf-engine.js, PdfReadError): их тексты написаны для пользователя.
// Тексты других ошибок (разбор выписки) не показываются: в них может оказаться строка выписки.
const PDF_ERROR_CODES = ['NOT_PDF', 'NO_PDFJS', 'EMPTY', 'PASSWORD', 'FAILED', 'NO_TEXT_LAYER'];

function makeElement(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);

  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);

  return node;
}

function add(parent, child) {
  parent.appendChild(child);
  return child;
}

function formatValue(value) {
  if (value === null || value === undefined || value === '') {
    return '—';
  }

  return String(value);
}

/** 2026-11-03 -> 03.11.2026; другое значение показывается как есть. */
function formatDate(value) {
  const match = typeof value === 'string'
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
    : null;

  return match
    ? match[3] + '.' + match[2] + '.' + match[1]
    : formatValue(value);
}

/** Та же сумма в другой валюте: вместо ₸ код валюты, как в остальном приложении («− 12,00 USD»). */
function inCurrency(formatMinorFn, currency) {
  if (!currency || currency === 'KZT') return formatMinorFn;
  return (minor) => String(formatMinorFn(minor)).replace('₸', currency);
}

/** Сумма со знаком, как в макете: «+ 25 000 ₸» для поступления, «− 4 200 ₸» для списания. */
function formatSignedMoney(formatMinorFn, value, direction) {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    !Number.isFinite(Number(value))
  ) {
    return '—';
  }

  const sign = direction === 'Credit'
    ? '+ '
    : direction === 'Debit'
      ? '− '
      : '';

  // Без известного направления сумма показывается как есть, со своим знаком.
  return sign
    ? sign + formatMinorFn(Math.abs(Number(value)))
    : formatMinorFn(Number(value));
}

function typeLabel(value) {
  return Object.prototype.hasOwnProperty.call(TYPE_LABELS, value)
    ? TYPE_LABELS[value]
    : formatValue(value);
}

function getWorkerSrc(documentRef) {
  const meta = documentRef.querySelector(
    'meta[name="pdfjs-worker"]'
  );

  return meta ? meta.getAttribute('content') || '' : '';
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }

  if (bytes < 1024) {
    return bytes + ' Б';
  }

  if (bytes < 1024 * 1024) {
    return (bytes / 1024)
      .toFixed(1)
      .replace('.', ',') + ' КБ';
  }

  return (bytes / (1024 * 1024))
    .toFixed(2)
    .replace('.', ',') + ' МБ';
}

function clear(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export function mountImportSection({
  root,
  documentRef,
  readPdf: readPdfImpl = defaultReadPdf,
  onConfirm,
  // QUEUE-13: { load, cancel } — блок «Последние импорты» под карточкой импорта.
  recentImports = null,
  // Прошлые импорты для сверки цепочкой (Forte, Home Credit): () => Promise<ImportLog rows>.
  loadImportLog = null,
  buildPreview: buildPreviewImpl = defaultBuildPreview,
  formatMinor: formatMinorImpl = formatMinor
} = {}) {
  if (!root || !documentRef) {
    throw new TypeError(
      'Для раздела «Импорт» нужны root и documentRef.'
    );
  }

  let destroyed = false;
  let requestNumber = 0;
  let currentPreview = null;
  let currentFileInfo = null;
  let confirming = false;

  clear(root);

  // Шаги импорта (макет v3): файл -> проверка -> запись

  const stepList = add(root, makeElement(documentRef, 'ol', 'steps'));
  stepList.setAttribute('aria-label', 'Шаги импорта');
  const stepNodes = ['Файл', 'Проверка', 'Запись'].map((label, index) => {
    const item = add(stepList, makeElement(documentRef, 'li', ''));
    add(item, makeElement(documentRef, 'i', '', index + 1));
    add(item, makeElement(documentRef, 'span', '', label));
    return item;
  });

  /** 0 — выбор файла, 1 — проверка, 2 — запись, 3 — всё пройдено. */
  function setStep(step) {
    stepNodes.forEach((item, index) => {
      item.className = index === step ? 'now' : index < step ? 'past' : '';
      item.setAttribute('aria-current', index === step ? 'step' : 'false');
    });
  }

  // Слева — файл и сверка, справа (после разбора) — операции и запись.

  const columns = add(root, makeElement(documentRef, 'div', 'grid import-grid'));

  const card = add(
    columns,
    makeElement(documentRef, 'section', 'card import-card')
  );

  card.setAttribute('aria-labelledby', 'import-section-title');

  const header = add(
    card,
    makeElement(documentRef, 'div', 'section-head')
  );

  const headingGroup = add(
    header,
    makeElement(documentRef, 'div', '')
  );

  const title = add(
    headingGroup,
    makeElement(documentRef, 'h2', '', 'Выписка')
  );

  title.id = 'import-section-title';

  const filePill = add(
    header,
    makeElement(documentRef, 'span', 'pill', '')
  );
  filePill.hidden = true;

  const statusHost = add(card, makeElement(documentRef, 'div', ''));

  // Выбор файла: перетащить или нажать кнопку. После разбора блок сжимается до строки с именем файла.

  const picker = add(
    card,
    makeElement(documentRef, 'div', 'import-picker drop')
  );

  const dropIcon = add(picker, createIcon(documentRef, 'import'));
  const dropTitle = add(picker, makeElement(documentRef, 'b', 'drop-title', 'Перетащите PDF сюда'));
  const dropHint = add(
    picker,
    makeElement(documentRef, 'span', 'muted', 'Банк, счёт и период определятся сами. Поддерживаются Kaspi Gold и Freedom Super Card: текстовый PDF, не скан.')
  );

  const fileMeta = add(
    picker,
    makeElement(
      documentRef,
      'div',
      'import-file-meta',
      ''
    )
  );

  const fileInput = add(
    picker,
    makeElement(documentRef, 'input', 'import-file-input')
  );

  fileInput.type = 'file';
  fileInput.accept = 'application/pdf,.pdf';

  fileInput.setAttribute(
    'aria-label',
    'Выбрать PDF-выписку'
  );

  const pickerLabel = add(
    picker,
    makeElement(documentRef, 'label', 'btn primary', 'Выбрать PDF')
  );

  pickerLabel.setAttribute('for', 'import-pdf-file');
  fileInput.id = 'import-pdf-file';

  function setPicker(compact) {
    picker.className = compact ? 'import-picker' : 'import-picker drop';
    for (const node of [dropIcon, dropTitle, dropHint]) {
      // у SVG нет свойства hidden: прячем классом
      if (node === dropIcon) node.setAttribute('class', compact ? 'ico is-hidden' : 'ico');
      else node.hidden = compact;
    }
    pickerLabel.className = compact ? 'btn secondary' : 'btn primary';
    pickerLabel.textContent = compact ? 'Выбрать другой PDF' : 'Выбрать PDF';
  }

  // Состояние обработки: карточка состояния из макета (тег, заголовок, текст) или строка

  const status = add(
    statusHost,
    makeElement(documentRef, 'div', 'sr-only')
  );

  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  function fillCard(box, kind, { tag, title, text, details, action } = {}) {
    box.textContent = '';
    clear(box);
    box.className = 'st' + (kind ? ' ' + kind : '');

    if (tag) add(box, makeElement(documentRef, 'div', 'tag', tag));
    if (title) add(box, makeElement(documentRef, 'h3', '', title));
    if (text) add(box, makeElement(documentRef, 'p', '', text));
    if (details) add(box, makeElement(documentRef, 'p', 'muted', details));

    if (action) {
      const buttons = add(box, makeElement(documentRef, 'div', 'btns'));
      add(buttons, action);
    }
  }

  setStep(0);

  // Предпросмотр

  const preview = add(
    card,
    makeElement(documentRef, 'div', 'import-preview')
  );

  // Правая карточка: операции и запись. Появляется после разбора файла.

  const writeCard = add(
    columns,
    makeElement(documentRef, 'section', 'card import-card import-write')
  );
  writeCard.setAttribute('aria-labelledby', 'import-write-title');
  writeCard.hidden = true;

  const writeTitle = add(writeCard, makeElement(documentRef, 'h2', '', 'Операции'));
  writeTitle.id = 'import-write-title';

  const rowsBox = add(writeCard, makeElement(documentRef, 'div', 'import-preview'));

  // Запись (блок .confirm из макета): счётчики, кнопка и результат записи рядом с ней

  const confirmBox = add(
    writeCard,
    makeElement(documentRef, 'div', 'confirm import-confirm')
  );

  add(
    confirmBox,
    makeElement(documentRef, 'h3', '', 'Запись в таблицу')
  );

  const confirmCounts = {};

  for (const [key, label] of [
    ['count', 'Операций в выписке'],
    ['duplicates', 'Похожи на другую операцию выписки'],
    ['warnings', 'Предупреждений']
  ]) {
    const row = add(confirmBox, makeElement(documentRef, 'div', 'kv'));
    add(row, makeElement(documentRef, 'span', '', label));
    confirmCounts[key] = add(row, makeElement(documentRef, 'b', '', '—'));
  }

  const confirmNote = add(confirmBox, makeElement(documentRef, 'p', ''));

  add(
    confirmNote,
    makeElement(documentRef, 'b', '', 'Выписка записывается целиком.')
  );

  add(
    confirmNote,
    makeElement(
      documentRef,
      'span',
      '',
      ' Операции, которые уже есть в таблице, приложение пропустит. Возможные дубликаты запишет и попросит вас решить по ним в разделе «Операции».'
    )
  );

  function setConfirmCounts(values) {
    for (const key of Object.keys(confirmCounts)) {
      confirmCounts[key].textContent = values ? String(values[key]) : '—';
    }
  }

  const actions = add(
    confirmBox,
    makeElement(documentRef, 'div', 'actions import-actions')
  );

  const confirmButton = add(
    actions,
    makeElement(
      documentRef,
      'button',
      'btn primary',
      'Записать в таблицу'
    )
  );

  confirmButton.type = 'button';
  confirmButton.disabled = true;
  confirmButton.setAttribute('aria-disabled', 'true');

  // Результат записи показывается сразу под кнопками подтверждения.
  const resultBox = add(
    confirmBox,
    makeElement(documentRef, 'div', 'import-result')
  );

  resultBox.setAttribute('role', 'status');
  resultBox.setAttribute('aria-live', 'polite');

  function clearResult() {
    resultBox.textContent = '';
    clear(resultBox);
    resultBox.className = 'import-result';
  }

  function showResult(kind, card) {
    fillCard(resultBox, kind, card);
    resultBox.className += ' import-result';
  }

  function operationsLink() {
    const link = makeElement(documentRef, 'a', 'btn secondary', 'Открыть операции');
    link.setAttribute('href', '#operations');
    return link;
  }

  function setStatus(message, kind = '') {
    status.textContent = '';
    clear(status);
    status.className = 'st' + (kind ? ' ' + kind : '');
    status.textContent = message;
  }

  function setScreenReaderStatus(message) {
    status.textContent = '';
    clear(status);
    status.className = 'sr-only';
    status.textContent = message;
  }

  function setConfirmEnabled(enabled) {
    confirmButton.disabled = !enabled;
    confirmButton.setAttribute('aria-disabled', String(!enabled));
  }

  function canConfirm(result) {
    if (
      typeof onConfirm !== 'function' ||
      !result ||
      !currentFileInfo ||
      !currentFileInfo.hash
    ) return false;
    const drafts = Array.isArray(result.drafts) ? result.drafts : [];
    const rejected = Array.isArray(result.rejected) ? result.rejected : [];
    const report = result.report || {};
    const totals = report.totals || {};

    // В этой кнопке нет сценария частичного импорта: все строки должны пройти сверку.
    return drafts.length > 0 &&
      rejected.length === 0 &&
      report.canAutoComplete === true &&
      totals.balanceMismatch !== true;
  }

  // Повтор разрешает сам источник ошибки (error.recoverable). Без этого поля действует
  // прежнее правило по коду: UNKNOWN и CONFLICT нельзя повторять вслепую, нужна сверка.
  function canRetry(error) {
    if (error && error.recoverable !== undefined) return error.recoverable === true;
    return ['SESSION', 'PARTIAL', 'FAILED', 'BLOCKED'].includes(error && error.code);
  }

  function getErrorMessage(error) {
    // Не выводим исходный текст сетевой/серверной ошибки: он может содержать
    // заголовки запроса, токен или другие чувствительные данные.
    const general = error && ERROR_MESSAGES[error.code]
      ? ERROR_MESSAGES[error.code]
      : ERROR_MESSAGES.FAILED;
    // Технический код причины (только имя вида INVALID_SHEET_VALUE, без текста и данных) помогает
    // понять, что именно заблокировало импорт, не раскрывая содержимое таблицы.
    const name = (value) => (typeof value === 'string' && /^[A-Za-z][A-Za-z_]{2,40}$/.test(value) ? value : null);
    const detail = name(error?.reason) ?? name(error?.cause?.code) ?? name(error?.cause?.name !== 'Error' ? error?.cause?.name : null);
    const text = (detail && Object.hasOwn(REASON_MESSAGES, detail)) ? REASON_MESSAGES[detail] : general;
    const sheet = name(error?.sheetName) ? ', лист ' + error.sheetName : '';
    const row = Number.isSafeInteger(error?.rowNumber) ? ', строка ' + error.rowNumber : '';
    const column = name(error?.column) ? ', колонка ' + error.column : '';
    const columns = Array.isArray(error?.columns) ? error.columns.map(name).filter(Boolean) : [];
    const filled = columns.length ? ', заполнено: ' + columns.join(', ') : '';
    return detail ? text + ' (код: ' + detail + sheet + row + column + filled + ')' : text;
  }

  async function confirmImport() {
    if (destroyed || confirming || !currentPreview ||
        !currentFileInfo || !canConfirm(currentPreview)) return;

    confirming = true;
    setConfirmEnabled(false);
    fileInput.disabled = true;
    setStep(2);
    confirmButton.textContent = 'Записываем…';
    showResult('', {
      tag: 'Запись выполняется',
      title: 'Запись выполняется…',
      text: 'Не закрывайте страницу до окончания записи. Если связь прервётся, запись можно будет продолжить.'
    });

    try {
      const result = await onConfirm({
        preview: currentPreview,
        fileInfo: { ...currentFileInfo }
      });

      if (destroyed) return;
      if (!result || !['Completed', 'CompletedWithWarnings'].includes(result.importStatus)) {
        const error = new Error('Сервис записи не подтвердил завершение импорта.');
        error.code = 'UNKNOWN';
        throw error;
      }

      const importedCount = Number.isFinite(Number(result.importedCount))
        ? Number(result.importedCount) : 0;
      const duplicateCount = Number.isFinite(Number(result.duplicateCount))
        ? Number(result.duplicateCount) : 0;
      // W8: duplicateCount — точные дубли, они не записаны; possibleDuplicateCount — совпадение только
      // по дате и сумме, такие операции записаны и ждут проверки в листе ImportDuplicates.
      const possibleDuplicateCount = Number.isFinite(Number(result.possibleDuplicateCount))
        ? Number(result.possibleDuplicateCount) : 0;
      const warning = result.importStatus === 'CompletedWithWarnings';
      const tail = 'уже были в таблице и не записаны повторно — ' + duplicateCount +
        (possibleDuplicateCount > 0
          ? '; записано возможных дубликатов (та же дата и сумма) — ' + possibleDuplicateCount + ', решите по ним в разделе «Операции»'
          : '') +
        (Number(result.categorizedCount) > 0 ? '; категория поставлена по вашим правилам — ' + Number(result.categorizedCount) : '') +
        (result.ruleWarning ? '. ' + result.ruleWarning.replace(/\.$/, '') : '') +
        '. Статус: ' + IMPORT_STATUS_LABELS[result.importStatus] + '.';

      const kind = warning ? 'wn' : 'ok';
      // Заголовки карточек из макета («Запись завершена…»); тексты итогов — из M2.
      const heading = warning
        ? { tag: 'Завершена с предупреждениями', title: 'Запись завершена с предупреждениями' }
        : { tag: 'Запись завершена', title: 'Запись завершена' };

      if (result.alreadyCompleted === true) {
        // Повторной записи не было, поэтому заголовка «Запись завершена» здесь нет.
        showResult(kind, {
          text: 'Этот файл уже был импортирован. Повторная запись не выполнялась. ' +
            'Операций в прошлом импорте: ' + importedCount + '; ' + tail,
          action: operationsLink()
        });
      } else if (result.importedCount === 0) {
        showResult(kind, {
          ...heading,
          text: 'Импорт завершён' + (warning ? ' с предупреждениями' : '') +
            '. Новых операций нет: все операции из файла уже есть в таблице; ' + tail,
          action: operationsLink()
        });
      } else {
        showResult(kind, {
          ...heading,
          text: 'Импорт завершён' + (warning ? ' с предупреждениями' : '') +
            ': добавлено ' + importedCount + ' операций; ' + tail,
          action: operationsLink()
        });
      }
      setStep(3);
      // Записанные операции больше не нужны в предпросмотре: они есть в разделе «Операции».
      clear(rowsBox);
      rowsBox.hidden = true;
      writeTitle.hidden = true;
      confirmButton.textContent = 'Записано';
      recent?.reload();
    } catch (error) {
      if (destroyed) return;
      showResult('err', { text: getErrorMessage(error) });
      confirmButton.textContent = 'Повторить запись';
      setConfirmEnabled(Boolean(currentPreview) && canRetry(error));
    } finally {
      confirming = false;
      if (!destroyed) fileInput.disabled = false;
    }
  }

  // Формирование предпросмотра

  function renderResult(result) {
    clear(preview);
    clear(rowsBox);
    rowsBox.hidden = false;
    writeTitle.hidden = false;
    writeCard.hidden = false;
    setPicker(true);
    setStep(1);

    const info = result.info || {};

    const drafts = Array.isArray(result.drafts)
      ? result.drafts
      : [];

    const rejected = Array.isArray(result.rejected)
      ? result.rejected
      : [];

    const report = result.report || {};
    const totals = report.totals || {};

    const duplicates = Array.isArray(result.duplicates)
      ? result.duplicates
      : [];

    const duplicateById = new Map(
      duplicates
        .filter(item => item && item.draftId)
        .map(item => [item.draftId, item])
    );

    const draftById = new Map(
      drafts
        .filter(draft => draft && draft.draftId)
        .map(draft => [draft.draftId, draft])
    );

    const isDuplicate = draft => Boolean(draft) && duplicateById.has(draft.draftId);

    const needsAttention = draft =>
      Boolean(draft) && !isDuplicate(draft) &&
      Boolean(draft.check) && draft.check.status === 'Review';

    // Период (строка kv из макета); имя файла уже видно рядом с кнопкой выбора

    const summary = add(
      preview,
      makeElement(documentRef, 'section', 'import-summary')
    );

    for (const [label, value] of [
      ['Период', formatDate(info.periodStart) + ' — ' + formatDate(info.periodEnd)]
    ]) {
      const item = add(
        summary,
        makeElement(documentRef, 'div', 'kv')
      );

      add(item, makeElement(documentRef, 'span', '', label));
      add(item, makeElement(documentRef, 'b', '', value));
    }

    // Итог проверки: одно уведомление

    const checks0 = Array.isArray(report.checks) ? report.checks : [];
    const ready = report.canAutoComplete === true &&
      rejected.length === 0 &&
      !totals.balanceMismatch;

    filePill.hidden = false;
    filePill.className = ready ? 'pill good' : 'pill warn';
    filePill.textContent = ready ? 'Прочитана' : 'Есть замечания';

    const notice = add(
      preview,
      makeElement(
        documentRef,
        'div',
        ready ? 'notice import-checks' : 'notice warning import-checks'
      )
    );

    if (ready) {
      add(notice, makeElement(documentRef, 'b', '', 'Предпросмотр готов'));
      add(
        notice,
        makeElement(
          documentRef,
          'p',
          '',
          'Распознано ' + drafts.length +
            ' операций, нераспознанных строк нет. ' +
            (checks0.some((c) => c && c.code === 'SOURCE_SUMMARY_MISMATCH')
              ? checks0.find((c) => c.code === 'SOURCE_SUMMARY_MISMATCH').message + '. Записать можно: все строки выписки распознаны. Остаток не сверялся: в выписке нет начального остатка. '
              : checks0.some((c) => c && c.code === 'FIRST_STATEMENT')
                ? checks0.find((c) => c.code === 'FIRST_STATEMENT').message + '. Записать можно: все строки выписки распознаны. '
              : checks0.some((c) => c && c.code === 'RECONCILIATION_INCOMPLETE')
                ? 'Итоги по типам операций совпали с шапкой выписки. Остаток не сверялся: в выписке нет начального остатка. '
                : 'Сверка с итогами выписки совпала. ') +
            'Пока ничего не записано в Google Таблицу.'
        )
      );
    } else {
      add(notice, makeElement(documentRef, 'b', '', 'Выписку пока нельзя записать'));
      add(
        notice,
        makeElement(
          documentRef,
          'p',
          '',
          'Проверьте предупреждения, расхождения и нераспознанные строки.'
        )
      );

      if (totals.balanceMismatch) {
        add(
          notice,
          makeElement(
            documentRef,
            'p',
            '',
            'Расчётный остаток не совпадает с остатком в выписке.'
          )
        );
      }

      const checks = Array.isArray(report.checks)
        ? report.checks
        : [];

      if (checks.length) {
        const list = add(
          notice,
          makeElement(documentRef, 'ul', 'import-check-list')
        );

        for (const check of checks) {
          add(
            list,
            makeElement(documentRef, 'li', '', formatValue(check && check.message))
          );
        }
      }
    }

    // Итоги: поступления, списания, число операций

    const stats = add(
      preview,
      makeElement(documentRef, 'div', 'stats')
    );

    for (const [label, value] of [
      ['Поступления', formatSignedMoney(formatMinorImpl, totals.credit, 'Credit')],
      ['Списания', formatSignedMoney(formatMinorImpl, totals.debit, 'Debit')],
      ['Операции', String(drafts.length)]
    ]) {
      const cell = add(stats, makeElement(documentRef, 'div', ''));
      add(cell, makeElement(documentRef, 'small', '', label));
      add(cell, makeElement(documentRef, 'b', '', value));
    }

    // Мультивалютная карта: итоги второго и следующих счетов (у первого они выше).
    const extraAccounts = Array.isArray(result.accounts) ? result.accounts.slice(1) : [];
    for (const account of extraAccounts) {
      const money = inCurrency(formatMinorImpl, account.currency);
      add(
        preview,
        makeElement(
          documentRef,
          'p',
          'muted import-account-line',
          'Счёт ' + account.currency + ': поступления ' + formatSignedMoney(money, account.credit, 'Credit') +
            ', списания ' + formatSignedMoney(money, account.debit, 'Debit') +
            ', операций ' + account.count + '. Записывается отдельным счётом.'
        )
      );
    }

    // Таблица операций

    const tableSection = add(
      rowsBox,
      makeElement(documentRef, 'section', 'import-rows')
    );

    if (!drafts.length) {
      add(
        tableSection,
        makeElement(
          documentRef,
          'p',
          'st wn',
          'Распознанных операций нет.'
        )
      );
    } else {
      // Свёрнутый вид: сначала строки, требующие внимания, и возможные дубликаты, затем первые по порядку.
      const shown = new Set();

      if (drafts.length > VISIBLE_ROWS) {
        drafts.forEach((draft, index) => {
          if (isDuplicate(draft) || (draft && draft.check && draft.check.status === 'Review')) {
            shown.add(index);
          }
        });

        for (let index = 0; index < drafts.length && shown.size < VISIBLE_ROWS; index++) {
          shown.add(index);
        }
      }

      // Если выделенных строк столько же, сколько всех, сворачивать нечего.
      const collapsible = shown.size > 0 && shown.size < drafts.length;

      const tableWrap = add(
        tableSection,
        makeElement(documentRef, 'div', 'import-table-wrap')
      );

      const table = add(
        tableWrap,
        makeElement(documentRef, 'table', 'import-table')
      );

      table.id = 'import-preview-table';

      add(
        table,
        makeElement(documentRef, 'caption', 'sr-only', 'Предпросмотр операций из PDF')
      );

      const thead = add(
        table,
        makeElement(documentRef, 'thead')
      );

      const headRow = add(
        thead,
        makeElement(documentRef, 'tr')
      );

      for (const label of ['Дата', 'Описание', 'Тип', 'Сумма', 'Статус']) {
        const th = add(
          headRow,
          makeElement(documentRef, 'th', '', label)
        );

        th.setAttribute('scope', 'col');
      }

      const tbody = add(
        table,
        makeElement(documentRef, 'tbody')
      );

      drafts.forEach((draft, index) => {
        const tx = draft && draft.tx ? draft.tx : {};
        const duplicate = isDuplicate(draft) ? duplicateById.get(draft.draftId) : null;

        const classes = [];
        if (duplicate) classes.push('dup', 'is-duplicate');
        if (collapsible && !shown.has(index)) classes.push('more');

        const row = add(
          tbody,
          makeElement(documentRef, 'tr', classes.join(' '))
        );

        const values = [
          formatDate(tx.date),
          formatValue(tx.description),
          typeLabel(tx.type),
          formatSignedMoney(inCurrency(formatMinorImpl, tx.currency), tx.amountMinor, tx.direction)
        ];

        for (let i = 0; i < values.length; i++) {
          add(
            row,
            makeElement(documentRef, 'td', ['import-date', 'import-description', 'import-type', 'import-amount'][i], values[i])
          );
        }

        const statusCell = add(row, makeElement(documentRef, 'td', 'import-status'));

        if (duplicate) {
          add(statusCell, makeElement(documentRef, 'span', 'pill warn', 'Возможный дубликат'));

          const details = duplicate.matchDetails || {};
          const other = details.withinImport ? draftById.get(details.otherDraftId) : null;

          if (other && other.tx && other.tx.date) {
            add(
              statusCell,
              makeElement(
                documentRef,
                'small',
                'rel',
                'Похоже на операцию от ' + formatDate(other.tx.date)
              )
            );
          }
        } else {
          const state = draft && draft.check && draft.check.status;

          add(
            statusCell,
            makeElement(
              documentRef,
              'span',
              state === 'Review' ? 'pill warn' : 'pill',
              STATUS_LABELS[state] || 'Неизвестный статус'
            )
          );
        }
      });

      if (collapsible) {
        const capRow = add(
          tableSection,
          makeElement(documentRef, 'div', 'cap-row')
        );

        const cap = add(
          capRow,
          makeElement(documentRef, 'p', 'muted tiny cap', 'Показаны ')
        );

        add(cap, makeElement(documentRef, 'span', 't-c', shown.size + ' из ' + drafts.length + ' операций.'));
        add(cap, makeElement(documentRef, 'span', 't-o', 'все ' + drafts.length + ' операций.'));

        const moreWrap = add(
          capRow,
          makeElement(documentRef, 'span', 'more-wrap')
        );

        const toggle = add(
          moreWrap,
          makeElement(documentRef, 'input', 'more-input')
        );

        toggle.type = 'checkbox';
        toggle.id = 'import-show-all';
        toggle.setAttribute('aria-controls', 'import-preview-table');

        const toggleLabel = add(
          moreWrap,
          makeElement(documentRef, 'label', 'more-btn')
        );

        toggleLabel.setAttribute('for', 'import-show-all');
        add(toggleLabel, makeElement(documentRef, 'span', 't-c', 'Показать все ' + drafts.length + ' операций'));
        add(toggleLabel, makeElement(documentRef, 'span', 't-o', 'Свернуть до ' + shown.size + ' операций'));
      }
    }

    // Возможные дубликаты

    if (duplicates.length) {
      const duplicateSection = add(
        rowsBox,
        makeElement(documentRef, 'div', 'notice warning import-duplicates')
      );

      const list = add(
        duplicateSection,
        makeElement(documentRef, 'ul', '')
      );

      const item = add(list, makeElement(documentRef, 'li', ''));

      add(
        item,
        makeElement(documentRef, 'b', '', 'Возможные дубликаты — ' + duplicates.length + '.')
      );

      add(
        item,
        makeElement(
          documentRef,
          'span',
          '',
          ' Так отмечены строки, которые приложение распознало как возможный повтор другой операции. Они выделены в таблице, а рядом указано, на какую операцию похожа строка. Приложение только отмечает их: не удаляет и не решает за вас.'
        )
      );
    }

    // Нераспознанные строки

    if (rejected.length) {
      const rejectedSection = add(
        preview,
        makeElement(documentRef, 'section', 'import-rejected')
      );

      add(
        rejectedSection,
        makeElement(documentRef, 'h3', '', 'Нераспознанные строки')
      );

      const list = add(
        rejectedSection,
        makeElement(documentRef, 'ul', '')
      );

      for (const item of rejected) {
        add(
          list,
          makeElement(
            documentRef,
            'li',
            '',
            'Строка ' +
              formatValue(item.index) +
              ': ' +
              formatValue(item.error)
          )
        );
      }
    }

    setConfirmCounts({
      count: drafts.length,
      duplicates: duplicates.length,
      warnings: duplicates.length + drafts.filter(needsAttention).length
    });

    setConfirmEnabled(canConfirm(result));
  }

  // Обработка PDF

  async function handleFile(file) {
    if (!file || destroyed) return;

    const currentRequest = ++requestNumber;
    let stage = 'read'; // уточнение ошибки показывается только для этапа чтения PDF

    currentPreview = null;
    currentFileInfo = null;
    confirming = false;
    setConfirmEnabled(false);
    confirmButton.textContent = 'Записать в таблицу';
    fileInput.disabled = false;
    clear(preview);
    clear(rowsBox);
    writeCard.hidden = true;
    filePill.hidden = true;
    setPicker(true);
    setStep(0);
    clearResult();
    setConfirmCounts(null);

    fileMeta.textContent =
      file.name + ' · ' + formatFileSize(file.size);

    setStatus('Чтение PDF и извлечение текста…');

    try {
      stage = 'read';
      const pdfData = await readPdfImpl(file, {
        workerSrc: getWorkerSrc(documentRef)
      });

      if (destroyed || currentRequest !== requestNumber) {
        return;
      }

      stage = 'parse';
      let imports;
      if (typeof loadImportLog === 'function') {
        try { imports = await loadImportLog(); } catch { imports = null; }
      }
      const result = await buildPreviewImpl(pdfData.pages, imports === undefined ? undefined : { imports });

      if (destroyed || currentRequest !== requestNumber) {
        return;
      }

      currentPreview = result;
      currentFileInfo = {
        name: file.name,
        size: file.size,
        hash: pdfData.fileHash || ''
      };

      if (!currentFileInfo.hash) {
        setStatus('Не удалось вычислить хеш PDF. Запись заблокирована.', 'err');
      }

      renderResult(result);

      const rejectedCount = Array.isArray(result.rejected)
        ? result.rejected.length
        : 0;

      const duplicateCount = Array.isArray(result.duplicates)
        ? result.duplicates.length
        : 0;

      const draftCount = Array.isArray(result.drafts)
        ? result.drafts.length
        : 0;

      const hashReady = Boolean(currentFileInfo.hash);
      const readyToConfirm = canConfirm(result);

      // Итог разбора виден в уведомлении предпросмотра; строка состояния остаётся только для
      // экранного диктора, чтобы на экране не было двух сообщений об одном. Без хеша — видна.
      (hashReady ? setScreenReaderStatus : setStatus)(
        (hashReady ? 'Предпросмотр готов: ' : 'Предпросмотр сформирован, но хеш PDF не получен: ') +
          draftCount +
          ' операций, ' +
          duplicateCount +
          ' возможных дубликатов, ' +
          rejectedCount +
          ' нераспознанных строк.' +
          (readyToConfirm ? ' Выписку можно записать.' : ' Запись пока недоступна.'),
        readyToConfirm ? 'good' : 'wn'
      );
    } catch (error) {
      if (destroyed || currentRequest !== requestNumber) {
        return;
      }

      // Карточка «Ошибка чтения файла» из макета. Уточнение показывается только для
      // ошибок чтения PDF: их тексты написаны для пользователя и не содержат данных выписки.
      const details =
        stage === 'read' && error && PDF_ERROR_CODES.includes(error.code) && typeof error.message === 'string'
          ? error.message
          : '';

      // Под карточкой снова виден полный выбор файла.
      setPicker(false);

      fillCard(status, 'err', {
        tag: 'Ошибка чтения файла',
        title: 'Не удалось прочитать файл',
        text: 'Файл пуст, не поддерживается, защищён паролем или является сканом. Выберите текстовый PDF без пароля.',
        details
      });
    }
  }

  function onFileChange(event) {
    const files =
      event && event.target && event.target.files;

    const file =
      files && files.length
        ? files[0]
        : null;

    if (file) {
      handleFile(file);
    }
  }

  function onDragOver(event) {
    event.preventDefault();
    if (!confirming) picker.className += picker.className.includes('is-over') ? '' : ' is-over';
  }

  function onDragLeave() {
    picker.className = picker.className.replace(' is-over', '');
  }

  function onDrop(event) {
    event.preventDefault();
    onDragLeave();
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file && !confirming) handleFile(file);
  }

  picker.addEventListener('dragover', onDragOver);
  picker.addEventListener('dragleave', onDragLeave);
  picker.addEventListener('drop', onDrop);
  fileInput.addEventListener('change', onFileChange);
  confirmButton.addEventListener('click', confirmImport);

  let recent = null;
  if (recentImports && typeof recentImports.load === 'function' && typeof recentImports.cancel === 'function') {
    const host = add(root, makeElement(documentRef, 'div', 'recent-imports-slot'));
    recent = mountRecentImports({ root: host, documentRef, loadRecentImports: recentImports.load, cancelImport: recentImports.cancel });
  }

  return {
    /** Идёт запись импорта в таблицу (смену таблицы и перезагрузку в это время не делаем). */
    isBusy: () => confirming || Boolean(recent?.isBusy()),
    destroy() {
      if (destroyed) return;

      destroyed = true;
      requestNumber++;

      fileInput.removeEventListener('change', onFileChange);
      confirmButton.removeEventListener('click', confirmImport);
      recent?.destroy();

      clear(root);
    }
  };
}

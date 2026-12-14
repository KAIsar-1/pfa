/**
 * Окна и уведомления раздела. Окно — <dialog>: фокус внутри, Escape и остальная страница неактивна — от браузера.
 *
 * createDialogs({ host, documentRef, windowRef }) -> { open, toast, closeAll, destroy }
 * open({ title, kind: 'center' | 'side', body, foot, onClose, returnFocus }) -> окно
 *   { close, setBody, setFoot, busy(text), fail(text, buttons), isOpen }
 * Весь текст выводится через textContent.
 */
import { createIcon } from './icons.js';

export const TOAST_MS = 10_000;

export function createDialogs({ host, documentRef = document, windowRef = documentRef.defaultView ?? null } = {}) {
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (className, text, onClick) => {
    const node = make('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  };
  const closeButton = (label, onClick) => {
    const node = button('round', '', onClick);
    node.setAttribute('aria-label', label);
    node.append(createIcon(documentRef, 'close'));
    return node;
  };
  const list = (nodes) => [nodes ?? []].flat().filter(Boolean);

  const opened = new Set();

  function open({ title, kind = 'center', body, foot, onClose, returnFocus, focus } = {}) {
    const before = documentRef.activeElement ?? null;
    const dialog = make('dialog', `dlg is-${kind}`);
    dialog.setAttribute('aria-label', title);
    const head = make('div', 'dlg-head');
    const bodyEl = make('div', 'dlg-body');
    const status = make('div', 'dlg-status');
    status.setAttribute('role', 'alert');
    const footEl = make('div', 'dlg-foot');
    let isOpen = true;
    let isBusy = false;

    const finish = () => {
      if (!isOpen) return;
      isOpen = false;
      opened.delete(view);
      dialog.remove();
      const target = before?.isConnected && before !== documentRef.body ? before : returnFocus?.();
      target?.focus?.({ preventScroll: true });
      onClose?.();
    };
    const close = () => {
      if (!isOpen) return;
      dialog.close?.();
      finish();
    };
    const userClose = () => { if (!isBusy) close(); };
    const closer = closeButton('Закрыть', userClose);
    head.append(make('h2', null, title), closer);
    dialog.append(head, bodyEl, status, footEl);

    const view = Object.freeze({
      close,
      isOpen: () => isOpen,
      setBody: (nodes) => bodyEl.replaceChildren(...list(nodes)),
      setFoot: (nodes) => { const next = list(nodes); footEl.replaceChildren(...next); footEl.hidden = next.length === 0; },
      say: (text) => { status.textContent = text ?? ''; status.className = 'dlg-status'; },
      /** Идёт запись: поля и кнопки выключены, закрыть окно нельзя. */
      busy(text) {
        isBusy = true;
        bodyEl.inert = true;
        footEl.inert = true;
        closer.disabled = true;
        status.textContent = text;
        status.className = 'dlg-status muted';
      },
      /** Запись не удалась: поля остаются выключены, чтобы повтор записал ровно то же самое. */
      fail(text, buttons) {
        isBusy = false;
        footEl.inert = false;
        closer.disabled = false;
        status.textContent = text;
        status.className = 'dlg-status is-error';
        view.setFoot(buttons);
        list(buttons).at(-1)?.focus?.();
      },
    });
    view.setBody(typeof body === 'function' ? body(view) : body);
    view.setFoot(typeof foot === 'function' ? foot(view) : foot);

    // Escape закрываем сами и сразу: событие close браузер присылает только со следующим кадром.
    dialog.addEventListener('cancel', (event) => { if (event.target === dialog) { event.preventDefault(); userClose(); } });
    dialog.addEventListener('close', (event) => { if (!event || event.target === dialog) finish(); });
    // Закрытие нажатием мимо окна: только если и нажали, и отпустили снаружи (выделение текста не закрывает).
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (event) => { pressedOutside = event.target === dialog; });
    dialog.addEventListener('click', (event) => { if (event && event.target === dialog && pressedOutside) userClose(); });

    opened.add(view);
    host.append(dialog);
    dialog.showModal?.();
    focus?.()?.focus?.();
    return view;
  }

  // ---- уведомление внизу экрана ----
  const toastHost = make('div', 'toast-host');
  toastHost.setAttribute('role', 'status');
  host.append(toastHost);
  let timer = null;
  const stopTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  const hideToast = () => { stopTimer(); toastHost.replaceChildren(); };

  /** Уведомление; с action — кнопка рядом. sticky — не исчезает само. */
  function toast(text, { action = null, sticky = false, error = false } = {}) {
    hideToast();
    const box = make('div', `toast${error ? ' is-error' : ''}`);
    box.append(make('span', null, text));
    if (action) box.append(button('toast-action', action.label, () => { hideToast(); action.run(); }));
    if (!sticky || error) box.append(closeButton('Закрыть уведомление', hideToast));
    toastHost.append(box);
    if (sticky) return;
    const start = () => { stopTimer(); timer = setTimeout(hideToast, TOAST_MS); timer?.unref?.(); };
    for (const name of ['pointerenter', 'focusin']) box.addEventListener(name, stopTimer);
    for (const name of ['pointerleave', 'focusout']) box.addEventListener(name, start);
    start();
  }

  const closeAll = () => { for (const view of [...opened].reverse()) view.close(); };
  // Переход в другой раздел (в том числе кнопкой «Назад») закрывает окна: иначе страница останется неактивной.
  const onLeave = () => { closeAll(); hideToast(); };
  windowRef?.addEventListener?.('hashchange', onLeave);

  return Object.freeze({
    open, toast, hideToast, closeAll, make, button,
    destroy() {
      windowRef?.removeEventListener?.('hashchange', onLeave);
      onLeave();
      toastHost.remove();
    },
  });
}

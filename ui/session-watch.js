// Наблюдатель за сессией: auth.js узнаёт об истечении срока только при обращении к состоянию (getState()).
// Пока вход активен, наблюдатель периодически дёргает getState() и проверяет сессию при возврате на вкладку,
// поэтому интерфейс получает событие «сессия истекла» вовремя. Токен модуль не видит.

export function createSessionWatch({
  auth,
  intervalMs = 15_000,
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
  visibilityTarget = globalThis.document,
} = {}) {
  if (!auth || typeof auth.getState !== 'function' || typeof auth.subscribe !== 'function') {
    throw new TypeError('auth с getState() и subscribe() обязателен');
  }
  let timer = null;
  let unsubscribe = null;

  const stopTimer = () => {
    if (timer !== null && clearTimeoutFn) clearTimeoutFn(timer);
    timer = null;
  };

  function schedule() {
    if (timer !== null || !setTimeoutFn) return;
    timer = setTimeoutFn(() => {
      timer = null;
      auth.getState(); // удаляет просроченный токен и рассылает событие подписчикам
      if (unsubscribe && timer === null && auth.getState().status === 'signed_in') schedule();
    }, intervalMs);
  }

  function onState(state) {
    if (state.status === 'signed_in') schedule();
    else stopTimer();
  }

  function onVisibility() {
    if (visibilityTarget?.visibilityState === 'visible') auth.getState();
  }

  function start() {
    if (unsubscribe) return;
    unsubscribe = auth.subscribe(onState);
    visibilityTarget?.addEventListener?.('visibilitychange', onVisibility);
    onState(auth.getState());
  }

  function stop() {
    if (!unsubscribe) return;
    unsubscribe();
    unsubscribe = null;
    stopTimer();
    visibilityTarget?.removeEventListener?.('visibilitychange', onVisibility);
  }

  return Object.freeze({ start, stop });
}

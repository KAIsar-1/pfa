// Тесты наблюдателя сессии: настоящий js/auth.js, поддельные Google, часы и таймеры.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuth } from '../js/auth.js';
import { createSessionWatch } from '../ui/session-watch.js';
import { tick } from './fake-dom.js';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const fakeGoogle = () => ({
  accounts: {
    oauth2: {
      initTokenClient: (cfg) => ({
        requestAccessToken: () => queueMicrotask(() => cfg.callback({ access_token: 'ya29.TEST', expires_in: 3600, scope: SCOPE })),
      }),
      hasGrantedAllScopes: () => true,
      revoke: (token, done) => done({}),
    },
  },
});

/** Ручные часы и таймеры: advance(ms) двигает время и запускает сработавшие таймеры по порядку. */
function makeClock() {
  const clock = { t: 1_000_000 };
  let nextId = 0;
  const timers = new Map();
  return {
    clock,
    setTimeoutFn(fn, ms) { nextId += 1; timers.set(nextId, { fn, at: clock.t + ms }); return nextId; },
    clearTimeoutFn(id) { timers.delete(id); },
    advance(ms) {
      const end = clock.t + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) if (timer.at <= end && (!next || timer.at < next.timer.at)) next = { id, timer };
        if (!next) break;
        timers.delete(next.id);
        clock.t = Math.max(clock.t, next.timer.at);
        next.timer.fn();
      }
      clock.t = end;
    },
    get pending() { return timers.size; },
  };
}

const setup = (over = {}) => {
  const time = makeClock();
  const auth = createAuth({ clientId: 'c.apps.googleusercontent.com', loadGis: async () => fakeGoogle(), now: () => time.clock.t, setTimeoutFn: null });
  const statuses = [];
  auth.subscribe((state) => statuses.push(state.status));
  const watch = createSessionWatch({ auth, intervalMs: 15_000, setTimeoutFn: time.setTimeoutFn, clearTimeoutFn: time.clearTimeoutFn, visibilityTarget: over.visibilityTarget ?? null });
  return { time, auth, statuses, watch };
};

test('истечение токена замечено без ручного getState(): подписчики получают expired', async () => {
  const { time, auth, statuses, watch } = setup();
  watch.start();
  await auth.signIn();
  assert.equal(time.pending, 1); // таймер проверки запущен
  time.advance(3_000_000); // 3000 с из 3600 с
  assert.equal(statuses.at(-1), 'signed_in');
  time.advance(600_000); // за запасом в 60 с до срока токен считается истёкшим
  assert.equal(statuses.at(-1), 'expired');
  assert.equal(time.pending, 0); // после истечения проверки прекращаются
  watch.stop();
});

test('без входа таймер не запускается', () => {
  const { time, watch } = setup();
  watch.start();
  assert.equal(time.pending, 0);
  watch.stop();
});

test('повторный вход после истечения снова запускает проверки', async () => {
  const { time, auth, statuses, watch } = setup();
  watch.start();
  await auth.signIn();
  time.advance(3_700_000);
  assert.equal(statuses.at(-1), 'expired');
  await auth.signIn();
  assert.equal(statuses.at(-1), 'signed_in');
  assert.equal(time.pending, 1);
  watch.stop();
});

test('возврат на вкладку проверяет сессию сразу; скрытая вкладка не проверяется', async () => {
  const handlers = {};
  const target = {
    visibilityState: 'hidden',
    addEventListener: (type, fn) => { handlers[type] = fn; },
    removeEventListener: (type) => { delete handlers[type]; },
  };
  const { time, auth, statuses, watch } = setup({ visibilityTarget: target });
  watch.start();
  await auth.signIn();
  time.clock.t += 3_700_000; // время ушло вперёд, таймеры не сработали (вкладка «спала»)
  handlers.visibilitychange();
  assert.equal(statuses.at(-1), 'signed_in'); // hidden: ничего не проверяется
  target.visibilityState = 'visible';
  handlers.visibilitychange();
  assert.equal(statuses.at(-1), 'expired');
  watch.stop();
  assert.equal(handlers.visibilitychange, undefined);
});

test('stop() отписывается и очищает таймер; повторные start/stop безопасны', async () => {
  const { time, auth, watch } = setup();
  watch.start();
  watch.start();
  await auth.signIn();
  assert.equal(time.pending, 1);
  watch.stop();
  assert.equal(time.pending, 0);
  watch.stop();
});

test('auth без getState/subscribe отклоняется', () => {
  assert.throws(() => createSessionWatch({}), TypeError);
  assert.throws(() => createSessionWatch({ auth: {} }), TypeError);
  void tick;
});

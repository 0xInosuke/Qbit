import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');

function consoleUI(stall) {
  const elements = new Map(), calls = [], timers = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, {});
    return elements.get(id);
  }
  const context = {
    document: { getElementById: get, addEventListener() {} },
    AbortController, AbortSignal,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    async fetch(url, options) {
      if (url === '/api/resources') return { ok: false };
      calls.push([url, options.method ?? 'GET']);
      const pending = () => new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
      if (stall === 'state' && calls.length === 1) return pending();
      if (stall === 'body' && options.method === 'POST') return { ok: true, json: pending };
      return { ok: true, json: async () => ({ wallets: [] }) };
    }
  };
  runInNewContext(source, context);
  context.render = () => {}; // Exercise request handling independently of the ledger display.
  function expire() {
    assert.equal(timers.size, 1);
    const [[abort, ms]] = timers;
    assert.equal(ms, 30_000);
    abort();
  }
  return { get, calls, timers, expire, request: context.request };
}

test('a stalled initial state request releases the console for manual refresh', async () => {
  const { get, calls, timers, expire } = consoleUI('state');
  assert.equal(get('work').inert, true);
  await get('refreshBtn').onclick();
  assert.equal(calls.length, 1);
  expire();
  await setImmediate();
  assert.equal(get('work').inert, false);
  assert.equal(get('status').textContent, 'Disconnected');
  assert.equal(get('error').hidden, false);
  assert.match(get('error').textContent, /timed out.*refresh/i);
  assert.equal(timers.size, 0);
  await get('refreshBtn').onclick();
  assert.equal(calls.length, 2);
  assert.equal(get('status').textContent, 'Connected');
  assert.equal(get('error').hidden, true);
  assert.equal(timers.size, 0);
});

test('a stalled payment response body warns about uncertain completion without replay', async () => {
  const { get, calls, timers, expire, request } = consoleUI('body');
  await setImmediate();
  const payment = request('send');
  await setImmediate();
  expire();
  await payment;
  assert.equal(get('work').inert, false);
  assert.equal(get('formError').hidden, false);
  assert.match(get('formError').textContent, /may have completed.*refresh.*check/i);
  assert.equal(timers.size, 0);
  await get('refreshBtn').onclick();
  assert.equal(get('formError').hidden, true);
  assert.equal(get('status').textContent, 'Connected');
  assert.deepEqual(calls, [['/api/state', 'GET'], ['/api/action', 'POST'], ['/api/state', 'GET']]);
});

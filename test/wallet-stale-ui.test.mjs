import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';

const asset = file => readFileSync(new URL('../wallet/public/' + file, import.meta.url), 'utf8');
const app = new Script(asset('app.js'), { filename: 'wallet/public/app.js' });
const html = asset('index.html');
const now = 1_800_000_000_000;

function snapshot(height, confirmed) {
  const amountSats = 700_000_000;
  return {
    height, updatedAt: now, walletLocked: true, stale: false,
    spendableSats: confirmed ? amountSats : 0, pendingSats: confirmed ? 0 : amountSats,
    immatureSats: 0, lockedSats: 0,
    receipts: [{
      txid: 'a'.repeat(64), vout: 0, address: 'qbcrt1z' + 'q'.repeat(58), time: now / 1000, amountSats,
      status: confirmed ? 'confirmed' : 'pending', confirmations: Number(confirmed),
      blockHeight: confirmed ? height : null,
    }],
  };
}

// Run the shipped event handlers with an in-memory document, clock and HTTP replies.
class Element extends EventTarget {
  dataset = {};
  classList = { toggle() {} };
  children = [];
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  get textContent() { return this.children.map(child => child.textContent ?? child).join(''); }
  set textContent(value) { this.replaceChildren(value); }
  setAttribute() {}
  removeAttribute() {}
  querySelectorAll() { return []; }
  click() { this.dispatchEvent(new Event('click')); }
}

async function viewer(first) {
  const nodes = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  const get = id => nodes.get(id);
  const filters = [...html.matchAll(/ data-filter="([^"]+)"/g)].map(([, filter]) => {
    const button = new Element();
    button.dataset.filter = filter;
    return button;
  });
  const document = Object.assign(new EventTarget(), {
    getElementById: get, querySelectorAll: () => filters,
    createElement: () => new Element(), createElementNS: () => new Element(),
  });
  let reply = first;
  const timers = new Set();
  app.runInNewContext({
    document, window: new EventTarget(), location: { hash: '#session=' + 'b'.repeat(64) },
    history: { replaceState() {} }, Date: class extends Date { static now() { return now; } },
    AbortController, setInterval() {}, clearInterval() {},
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    async fetch() {
      if (!reply) throw new Error('Offline');
      return { ok: true, status: 200, json: async () => reply };
    },
  });
  document.dispatchEvent(new Event('DOMContentLoaded'));
  await setImmediate();
  return {
    get, filters,
    expire() {
      assert.equal(timers.size, 1);
      for (const callback of timers) callback();
    },
    async refresh(next) {
      reply = next;
      get('refresh').click();
      await setImmediate();
    },
  };
}

function expectStale({ get, filters }) {
  assert.equal(get('state').textContent, 'Stale');
  assert.equal(get('notice').hidden, false);
  assert.equal(get('notice').textContent, 'Showing last known balances. ' +
    'Signing key status is unknown. Confirmations are unavailable. ' +
    'This page retries automatically while visible. Select Refresh to retry sooner.');
  assert.equal(get('wallet-lock').textContent, 'Unknown');
  assert.ok(get('rollback').hidden && get('receive').hidden);
  assert.ok(filters.every(button => button.disabled));
  assert.doesNotMatch(get('activity').textContent, /Confirmed|Pending|Transaction ID|qbcrt1z|confirmation/);
}

test('a stale first wallet response can show balances but cannot establish a confirmation or rollback', async () => {
  for (const fields of [{ stale: true, walletLocked: null }, { updatedAt: now - 8000 }, { updatedAt: now + 1001 }]) {
    const ui = await viewer({ ...snapshot(102, true), ...fields });
    expectStale(ui);
    assert.equal(ui.get('spendable').textContent, '7 QBIT');
    await ui.refresh(snapshot(103, false));
    assert.match(ui.get('activity').textContent, /Pending/);
    assert.equal(ui.get('rollback').hidden, true);
  }
});

test('wallet read failure clears receipts and filter or amount controls cannot restore them', async () => {
  const ui = await viewer(snapshot(102, true));
  assert.match(ui.get('activity').textContent, /Confirmed.*1 confirmation.*Transaction ID/);
  await ui.refresh(null);
  expectStale(ui);
  ui.filters.find(button => button.dataset.filter === 'confirmed').click();
  ui.get('hide').click();
  expectStale(ui);
  await ui.refresh(snapshot(103, false));
  assert.equal(ui.get('notice').hidden, true);
  assert.equal(ui.get('notice').textContent, '');
  assert.ok(ui.filters.every(button => !button.disabled));
  assert.match(ui.get('activity').textContent, /Pending/);
  assert.equal(ui.get('rollback').hidden, false);
  ui.expire();
  expectStale(ui);
  await ui.refresh(snapshot(103, false));
  assert.equal(ui.get('rollback').hidden, false);
  await ui.refresh(snapshot(104, true));
  assert.equal(ui.get('rollback').hidden, true);
  assert.match(ui.get('activity').textContent, /Confirmed.*#104/);
});

test('a cached reply at a newer height cannot promote a pending wallet receipt', async () => {
  const ui = await viewer(snapshot(103, false));
  await ui.refresh({ ...snapshot(104, true), stale: true, walletLocked: null });
  expectStale(ui);
  assert.equal(ui.get('height').textContent, '103');
  assert.equal(ui.get('pending').textContent, '7 QBIT');
  await ui.refresh(snapshot(104, true));
  assert.equal(ui.get('height').textContent, '104');
  assert.equal(ui.get('activity').children.length, 1);
  assert.match(ui.get('activity').textContent, /Confirmed.*1 confirmation/);
});

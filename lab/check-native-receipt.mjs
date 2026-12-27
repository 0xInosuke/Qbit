// Optional browser acceptance check. Only the fixture controller can mine
// or invalidate blocks. The explorer receives the restricted local reader.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../native/demo.mjs';
import { startExplorer } from '../native/server.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const viewports = [{ width: 1280, height: 820 }, { width: 360, height: 790 }];
let stage = 'startup';

async function receipt(page, height, state, blockHash, lab) {
  const confirmed = blockHash !== null;
  await page.waitForFunction(({ height, state }) => {
    const row = [...document.querySelectorAll('#view dt')].find(dt => dt.textContent === 'Index height');
    return row?.nextElementSibling.textContent === String(height) &&
      document.querySelector('#state').textContent === state;
  }, { height, state });

  const view = page.locator('#view[data-kind="receipt"]');
  assert.equal(await view.locator('h1').textContent(), 'Payment output');
  assert.equal(await view.locator('.receipt-amount').textContent(), '7 QBIT');
  assert.equal(await view.locator('.receipt-status').textContent(), confirmed ? 'Confirmed' : 'Pending');
  assert.equal(await view.locator('.peer-warning').isVisible(), true);
  const facts = await view.locator('dt').evaluateAll(labels => Object.fromEntries(labels.map(dt => {
    const value = dt.nextElementSibling;
    return [dt.textContent, { text: value.textContent, href: value.querySelector('a')?.getAttribute('href') }];
  })));
  assert.equal(facts['Output number'].text, '0');
  assert.equal(facts['Connected peers'].text, '0');
  assert.equal(facts['Transaction ID'].href, '#q=' + lab.txid);
  assert.equal(facts.Address.href, '#q=' + lab.target);
  assert.equal(facts.Block.text, confirmed ? '#' + height : 'Mempool');
  assert.equal(facts.Block.href, confirmed ? '#q=' + blockHash : undefined);
  assert.equal(facts.Confirmations.text, confirmed ? '1' : '0');
  assert.equal(facts['Confirmed balance'].text, confirmed ? '7 QBIT' : '0 QBIT');
  assert.equal(facts.Spendable.text, facts['Confirmed balance'].text);
  assert.equal(facts['Pending change'].text, confirmed ? '0 QBIT' : '+7 QBIT');
  assert.equal(new URL(page.url()).hash, '#q=' + lab.txid + '&vout=0');
  assert.equal(await page.locator('#notice').isVisible(), state === 'Stale');
}

async function exercise(browser, app, lab, reader) {
  const { rpc, txid, target, miner } = lab;
  const context = await browser.newContext({ viewport: viewports[0], serviceWorkers: 'block' });
  let blocked = 0, documents = 0, scriptErrors = 0;
  await context.route('**/*', route => {
    const request = route.request();
    if (new URL(request.url()).origin !== app.url || request.method() !== 'GET') {
      blocked++;
      return route.abort();
    }
    if (request.resourceType() === 'document') documents++;
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on('pageerror', () => scriptErrors++);
  const events = [];
  const payment = await rpc('getrawtransaction', txid, true);
  assert.equal(payment.vout[0].scriptPubKey.address, target);
  assert.equal(payment.vout[0].value, 7);

  async function capture(height, confirmed) {
    stage = 'index height ' + height;
    const tip = await rpc('getbestblockhash');
    const blockHash = confirmed ? tip : null;
    const pool = await rpc('getrawmempool', false, true);
    assert.deepEqual(pool.txids, confirmed ? [] : [txid]);
    await receipt(page, height, 'Live', blockHash, lab);
    const output = await rpc('gettxout', txid, 0, true);
    assert.equal(output.bestblock, tip);
    assert.equal(output.value, 7);
    assert.equal(output.confirmations, Number(confirmed));
    assert.ok(await rpc('getrawtransaction', txid, false, ...(confirmed ? [tip] : [])) === payment.hex);
    assert.deepEqual(await rpc('getrawmempool', false, true), pool);
    events.push({ height, tip, blockHash, confirmations: output.confirmations });
  }

  stage = 'open output';
  await page.goto(app.url + '/#q=' + txid);
  await page.locator('.io a[href$="&vout=0"]').click();
  await capture(101, false);
  stage = 'responsive layout';
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }

  stage = 'pause while mining';
  const pause = page.locator('#pause');
  await pause.click();
  const start = performance.now();
  const [old] = await rpc('generatetoaddress', 1, miner);
  // Hold the old view for at least one complete polling interval.
  await delay(3200);
  await receipt(page, 101, 'Paused', null, lab);
  const pauseHeldMs = Math.floor(performance.now() - start);
  await pause.click();
  await capture(102, true);

  stage = 'stale snapshot';
  reader.offline = true;
  await receipt(page, 102, 'Stale', old, lab);
  await rpc('invalidateblock', old);
  for (let i = 0; i < 2; i++) await rpc('generateblock', miner, []);
  await receipt(page, 102, 'Stale', old, lab);
  reader.offline = false;
  await capture(103, false);
  assert.notEqual(await rpc('getblockhash', 102), old);
  await rpc('generatetoaddress', 1, miner);
  await capture(104, true);

  stage = 'single address credit';
  await page.locator('#view dd a[href="#q=' + target + '"]').click();
  const history = page.locator('#view[data-kind="address"] #transactions');
  await history.waitFor();
  assert.equal(await history.locator('.tx-row').count(), 1);
  assert.equal(await history.locator('.tx-row').getAttribute('href'), '#q=' + txid);
  assert.equal(await history.locator('.amount').textContent(), '+7 QBIT');

  stage = 'ambiguous output link';
  await page.evaluate(id => { location.hash = 'q=' + id + '&vout=0&vout=1'; }, txid);
  assert.equal(await page.locator('#view[data-kind="missing"] h1').textContent(), 'Invalid output link');
  assert.equal(await rpc('verifychain', 4, 0), true);
  assert.deepEqual([documents, scriptErrors, blocked], [1, 0, 0]);
  return {
    chromium: browser.version(), documents, scriptErrors, blocked, viewports,
    txid, vout: 0, amountSats: 700_000_000, signedDigest: sha(Buffer.from(payment.hex, 'hex')),
    events, pauseHeldMs, staleMarked: true, addressCredits: 1, duplicateIndexRejected: true, level4: true,
  };
}

async function check(binary) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const lab = await fixture(binary);
  const reader = { offline: false };
  let app, browser;
  try {
    app = await startExplorer({ port: 0, rpc(method, ...args) {
      if (reader.offline) throw new Error('Forced reader outage');
      return lab.read(method, ...args);
    } });
    stage = 'headless Chromium';
    browser = await chromium.launch({
      executablePath: '/usr/bin/chromium', headless: true,
      args: ['--disable-background-networking', '--disable-component-update'],
    });
    return await exercise(browser, app, lab, reader);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await app?.close(); }
      finally { await lab.close(); }
    }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    const binary = process.argv[2];
    const binarySha256 = sha(readFileSync(binary));
    const report = await check(binary);
    console.log(JSON.stringify({
      result: 'pass', completedUTC: new Date().toISOString(), node: process.version,
      network: 'one disconnected regtest daemon', binarySha256, ...report, cleanShutdown: true,
    }, null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-native-receipt\.mjs:(\d+)/)?.[1] ?? 'unknown';
    console.error('Receipt browser check failed at ' + stage + ' (line ' + line + ')');
    process.exitCode = 1;
  }
}

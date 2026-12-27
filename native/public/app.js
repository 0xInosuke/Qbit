'use strict';

const $ = id => document.getElementById(id);
const view = $('view');
const input = $('query');
const pause = $('pause');
const number = n => n.toLocaleString('en-US');
const short = hash => hash.slice(0, 7) + '…' + hash.slice(-6);
const stamp = time => new Date(time).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const path = query => '#q=' + encodeURIComponent(query);

let paused = false;
let offline = false;
let previous = '';
let route, active, snapshot, signature;

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function icon(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + id);
  svg.append(use);
  return svg;
}

function link(href, className, ...children) {
  const anchor = el('a', className, ...children);
  anchor.href = href;
  return anchor;
}

function coins(sats, delta = false) {
  if (sats == null) return '—';
  const absolute = Math.abs(sats);
  const fraction = String(absolute % 1e8).padStart(8, '0').replace(/0+$/, '');
  const sign = sats < 0 ? '−' : delta && sats > 0 ? '+' : '';
  const value = sign + number(Math.floor(absolute / 1e8)) + (fraction ? '.' + fraction : '');
  const amount = el('span', 'amount', value, ' ', el('span', 'unit', 'QBIT'));
  amount.title = number(sats) + ' sat';
  return amount;
}

function age(seconds) {
  const time = el('time');
  time.dateTime = new Date(seconds * 1000).toISOString();
  time.title = stamp(seconds * 1000);
  return time;
}

function relativeTime(dateTime) {
  const seconds = Math.floor((Date.now() - Date.parse(dateTime)) / 1000);
  if (Math.abs(seconds) >= 86_400) return dateTime.slice(0, 10);
  // Rapid regtest mining can advance header times past the local clock.
  if (seconds < 0) return dateTime.slice(11, 19) + ' UTC';
  if (seconds < 5) return 'Just now';
  if (seconds < 60) return seconds + 's ago';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  return Math.floor(seconds / 3600) + 'h ago';
}

function metric(name, label, value, id) {
  const count = el('strong', 'value', number(value));
  if (id) count.id = id;
  return el('div', 'metric', el('div', 'line', icon(name), label), count);
}

function rowColumn(className, title, subtitle) {
  return el('div', className, el('strong', '', title), el('small', '', subtitle));
}

function blockRow(block) {
  const count = number(block.txCount) + (block.txCount === 1 ? ' tx' : ' txs');
  const row = link(path(block.hash), 'row block-row',
    el('span', 'badge', icon('block')),
    rowColumn('primary', '#' + number(block.height), age(block.time)),
    el('span', 'mono', short(block.hash)),
    rowColumn('secondary', count, number(block.size) + ' B'),
    icon('next'));
  row.title = block.hash;
  return row;
}

function transactionSummary(tx, address) {
  // Address history includes change outputs. Global listings show the total across all outputs.
  if (address) {
    const sum = entries => entries.reduce((total, entry) => total + (entry.address === address ? entry.sats : 0), 0);
    return rowColumn('secondary', coins(sum(tx.outputs) - sum(tx.inputs), true), 'Net change');
  }
  const source = tx.height == null ? 'Mempool' : 'Block #' + number(tx.height);
  return rowColumn('secondary', coins(tx.totalSats), tx.coinbase ? 'Coinbase' : source);
}

function txRow(tx, address) {
  const row = link(path(tx.txid), 'row tx-row',
    el('span', 'badge', icon(tx.coinbase ? 'mine' : 'tx')),
    rowColumn('primary', short(tx.txid), tx.time == null ? 'Pending' : age(tx.time)),
    transactionSummary(tx, address),
    icon('next'));
  row.title = tx.txid;
  return row;
}

function pageUrl(page) {
  const params = new URLSearchParams(route);
  params.set('page', page);
  return '#' + params;
}

function pager({ page, pages }) {
  return el('div', 'pager',
    page > 1 ? link(pageUrl(page - 1), '', 'Previous') : el('span'),
    'Page ' + number(page) + ' of ' + number(pages),
    page < pages ? link(pageUrl(page + 1), '', 'Next') : el('span'));
}

function panel(title, kind, rows, paging) {
  const head = el('div', 'head', el('h2', '', title));
  if (!paging) head.append(link('#list=' + kind, 'go', 'View all', icon('arrow')));
  const section = el('section', 'panel', head);
  section.id = kind;
  const address = paging?.type === 'address' ? paging.item.address : null;
  const renderRow = kind === 'blocks' ? blockRow : tx => txRow(tx, address);
  if (rows.length) section.append(...rows.map(renderRow));
  else section.append(el('p', 'empty', 'No ' + kind + ' to show.'));
  if (paging?.pages > 1) section.append(pager(paging));
  return section;
}

function facts(...pairs) {
  return el('dl', 'facts', ...pairs.map(([label, value, full]) =>
    el('div', full ? 'wide' : '', el('dt', '', label), el('dd', full ? 'mono' : '', value))));
}

function io(title, rows, { coinbase, paymentId }) {
  const heading = el('h2', '', title + ' (' + rows.length + ')');
  const section = el('section', 'panel', el('div', 'head', heading));
  if (coinbase) section.append(el('p', 'io', 'Coinbase · New block reward and fees'));
  for (const entry of rows) {
    const output = 'Output ' + entry.vout;
    let source;
    if (entry.txid) source = link(path(entry.txid), 'go', 'From ' + short(entry.txid) + ' · ' + output);
    else if (paymentId && entry.address) {
      source = link(path(paymentId) + '&vout=' + entry.vout, 'go', output, icon('arrow'));
    } else source = el('span', 'line', output);
    const address = entry.address
      ? link(path(entry.address), 'mono address-link', entry.address)
      : 'No standard address';
    section.append(el('div', 'io', source, address, coins(entry.sats)));
  }
  return section;
}

function overview({ info, blocks, transactions }) {
  return [
    el('div', 'metrics',
      metric('block', 'Block height', info.height, 'height'),
      metric('tx', 'Transactions', info.txCount),
      metric('pool', 'Mempool', info.pending),
      metric('peers', 'Connected peers', info.peers)),
    el('div', 'columns',
      panel('Latest blocks', 'blocks', blocks),
      panel('Latest transactions', 'transactions', transactions)),
  ];
}

function blockDetails(data) {
  const block = data.item;
  return [
    el('h1', '', 'Block #' + number(block.height)),
    facts(
      ['Block hash', block.hash, true],
      ['Previous block', block.previous ? link(path(block.previous), '', block.previous) : 'Genesis block', true],
      ['Timestamp', stamp(block.time * 1000)],
      ['Confirmations', number(block.confirmations)],
      ['Transactions', number(block.txCount)],
      ['Size', number(block.size) + ' bytes'],
      ['Weight', number(block.weight) + ' WU'],
      ['Height', number(block.height)]),
    panel('Block transactions', 'transactions', data.transactions, data),
  ];
}

function addressDetails(data) {
  const {
    address, balanceSats, spendableSats, immatureSats, pendingSats, receivedSats, sentSats, txCount,
  } = data.item;
  return [
    el('h1', '', 'Address'),
    facts(
      ['Address', address, true],
      ['Confirmed balance', coins(balanceSats)],
      ['Spendable', coins(spendableSats)],
      ['Immature', coins(immatureSats)],
      ['Pending change', coins(pendingSats, true)],
      ['Received', coins(receivedSats)],
      ['Sent', coins(sentSats)]),
    panel('Transaction history (' + number(txCount) + ')', 'transactions', data.transactions, data),
  ];
}

function transactionDetails(tx) {
  return [
    el('h1', '', 'Transaction'),
    facts(
      ['Transaction ID', tx.txid, true],
      ['Block', tx.blockHash ? link(path(tx.blockHash), '', '#' + number(tx.height)) : 'Mempool'],
      ['Confirmations', number(tx.confirmations)],
      ['Timestamp', tx.time == null ? 'Pending' : stamp(tx.time * 1000)],
      ['Total outputs', coins(tx.totalSats)],
      ['Fee', coins(tx.feeSats)],
      ['Type', tx.coinbase ? 'Coinbase' : 'Transfer']),
    el('div', 'columns',
      io('Inputs', tx.inputs, { coinbase: tx.coinbase }),
      io('Outputs', tx.outputs, { paymentId: tx.coinbase ? null : tx.txid })),
  ];
}

function receiptDetails({ info, item, account }) {
  const confirmed = item.blockHash !== null;
  const state = el('span', 'receipt-status', confirmed ? 'Confirmed' : 'Pending');
  state.dataset.status = confirmed ? 'confirmed' : 'pending';
  state.setAttribute('role', 'status');
  const rows = [
    el('div', 'receipt-heading', el('h1', '', 'Payment output'), state),
  ];
  if (info.peers === 0) {
    rows.push(el('p', 'peer-warning', 'No connected peers in this snapshot. The local node may be missing newer blocks.'));
  }
  rows.push(
    facts(
      ['Output amount', el('strong', 'receipt-amount', coins(item.sats))],
      ['Output number', String(item.vout)],
      ['Confirmations', number(item.confirmations)],
      ['Block', confirmed ? link(path(item.blockHash), '', '#' + number(item.height)) : 'Mempool'],
      ['Index height', number(info.height)],
      ['Connected peers', number(info.peers)],
      ['Transaction ID', link(path(item.txid), '', item.txid), true]),
    el('h2', '', 'Address balance'),
    facts(
      ['Address', link(path(item.address), '', item.address), true],
      ['Confirmed balance', coins(account.balanceSats)],
      ['Pending change', coins(account.pendingSats, true)],
      ['Spendable', coins(account.spendableSats)]));
  return rows;
}

function content(data) {
  switch (data.type) {
    case 'overview': return overview(data);
    case 'block': return blockDetails(data);
    case 'address': return addressDetails(data);
    case 'transaction': return transactionDetails(data.item);
    case 'receipt': return receiptDetails(data);
    case 'blocks':
    case 'transactions': {
      const title = data.type === 'blocks' ? 'Blocks' : 'Transactions';
      return [el('h1', '', title), panel(number(data.total) + ' ' + data.type, data.type, data.rows, data)];
    }
    case 'missing':
      if (route.has('vout')) return [
        el('h1', '', 'Output unavailable'),
        el('p', 'panel empty', 'Output ' + route.get('vout') + ' is unavailable in this private snapshot. ',
          link(path(route.get('q')), '', 'View transaction'))];
      return [
        el('h1', '', 'No results'),
        el('p', 'panel empty', 'No match in this private snapshot for “' + route.get('q') + '”.'),
      ];
    default: throw new Error('Invalid view');
  }
}

function connectionState() {
  if (!route) return ['Invalid link', 'idle'];
  if (offline) {
    const warning = snapshot
      ? 'Connection lost. Showing the last available snapshot.'
      : 'Private node unavailable. Check the connection and try again.';
    return ['Offline', 'warning', warning];
  }
  if (snapshot?.stale) return ['Stale', 'warning', 'The node is unavailable. Displayed data may be out of date.'];
  if (paused) return ['Paused', 'idle'];
  if (!snapshot) return ['Connecting', 'idle'];
  return ['Live', 'live'];
}

function status() {
  const [label, kind, warning = ''] = connectionState();
  const state = $('state');
  if (state.textContent !== label) state.textContent = label;
  state.dataset.status = kind;
  $('updated').textContent = snapshot ? 'Updated ' + stamp(snapshot.updatedAt) : '';
  const notice = $('notice');
  const message = warning && snapshot ? warning + ' Last update ' + stamp(snapshot.updatedAt) + '.' : warning;
  notice.hidden = !warning;
  if (notice.textContent !== message) notice.textContent = message;
}

function displayPage(data) {
  const rows = content(data);
  const focus = view.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
  const { type } = data;
  view.dataset.kind = type;
  const current = { block: 'blocks', transaction: 'transactions', receipt: 'transactions' }[type] ?? type;
  for (const item of document.querySelectorAll('nav a')) {
    if (item.hash === '#list=' + current || item.hash === '#' + current) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  if (type !== 'overview') {
    rows.unshift(link(previous || '#overview', 'back', '← ' + (previous ? 'Back' : 'Overview')));
  }
  view.replaceChildren(...rows);
  document.title = (view.querySelector('h1')?.textContent ?? 'Overview') + ' · Qbit Explorer';
  if (focus) {
    const target = [...view.querySelectorAll('a')].find(anchor => anchor.getAttribute('href') === focus);
    target?.focus({ preventScroll: true });
  }
}

function render(data) {
  const { updatedAt, stale, ...info } = data.info;
  if (!Number.isSafeInteger(updatedAt) || typeof stale !== 'boolean') throw new Error('Invalid snapshot');
  // Leave the page and keyboard focus intact when only freshness changed.
  const next = JSON.stringify({ ...data, info });
  if (signature !== next) {
    displayPage(data);
    signature = next;
  }
  snapshot = data.info;
  for (const node of view.querySelectorAll('time')) node.textContent = relativeTime(node.dateTime);
}

async function refresh() {
  if (active || !route) return;
  const request = new AbortController();
  active = request;
  const timeout = setTimeout(() => request.abort(), 20_000);
  try {
    const url = route.size ? '/api?' + route : '/api';
    const response = await fetch(url, { cache: 'no-store', signal: request.signal });
    if (active !== request) return;
    if (response.status === 400) {
      view.dataset.kind = 'missing';
      view.replaceChildren(
        link('#overview', 'back', '← Overview'),
        el('h1', '', 'Invalid search'),
        el('p', 'panel empty', 'Enter a block height, hash, transaction ID or address.'));
      offline = false;
      return;
    }
    if (!response.ok) throw new Error('Unavailable');
    const data = await response.json();
    if (active !== request) return;
    if (route.has('vout') && data.type !== 'missing') {
      if (data.type !== 'receipt' || data.item.txid !== route.get('q') ||
          data.item.vout !== Number(route.get('vout')) || data.account.address !== data.item.address) {
        throw new Error('Unexpected output');
      }
    }
    render(data);
    offline = false;
  } catch {
    if (active !== request) return;
    offline = true;
    if (!snapshot) view.replaceChildren(el('p', 'empty', paused ? 'Resume to retry.' : 'Retrying every 3 seconds…'));
  } finally {
    clearTimeout(timeout);
    if (active === request) {
      active = null;
      view.setAttribute('aria-busy', 'false');
      status();
    }
  }
}

function readRoute(hash) {
  const params = new URLSearchParams(hash.slice(1));
  // An output link must identify one exact outpoint. Never silently discard
  // an invalid index or select the first of several transaction IDs.
  if (params.has('vout')) {
    const id = params.get('q');
    const index = params.get('vout');
    if (params.size !== 2 || !/^[a-f0-9]{64}$/i.test(id) ||
        !/^(0|[1-9]\d{0,9})$/.test(index) || Number(index) > 0xffffffff) return null;
    return new URLSearchParams({ q: id.toLowerCase(), vout: index });
  }
  const result = new URLSearchParams();
  if (params.get('q')) result.set('q', params.get('q'));
  else if (['blocks', 'transactions'].includes(params.get('list'))) result.set('list', params.get('list'));
  if (result.size && /^[1-9]\d{0,6}$/.test(params.get('page'))) result.set('page', params.get('page'));
  return result;
}

function navigate() {
  active?.abort();
  active = null;
  route = readRoute(location.hash);
  document.body.classList.toggle('detail', route?.size !== 0);
  if (document.activeElement !== input) input.value = route?.get('q') || '';
  snapshot = signature = undefined;
  offline = false;
  status();
  window.scrollTo(0, 0);
  if (!route) {
    for (const item of document.querySelectorAll('nav a')) item.removeAttribute('aria-current');
    view.setAttribute('aria-busy', 'false');
    view.dataset.kind = 'missing';
    view.replaceChildren(
      link(previous || '#overview', 'back', '← ' + (previous ? 'Back' : 'Overview')),
      el('h1', '', 'Invalid output link'),
      el('p', 'panel empty', 'Search for the transaction and select an output.'));
    document.title = 'Invalid output link · Qbit Explorer';
    return;
  }
  view.dataset.kind = 'loading';
  view.setAttribute('aria-busy', 'true');
  view.replaceChildren(el('p', 'empty', 'Loading…'));
  refresh();
}

$('search').addEventListener('submit', event => {
  event.preventDefault();
  const query = input.value.trim();
  if (!query) return input.focus();
  const target = path(query);
  if (target === location.hash) refresh();
  else location.hash = target;
});

$('skip').addEventListener('click', event => {
  event.preventDefault();
  view.focus();
});

pause.addEventListener('click', () => {
  paused = !paused;
  pause.replaceChildren(icon(paused ? 'play' : 'pause'), paused ? 'Resume' : 'Pause');
  pause.title = paused ? 'Resume live refresh' : 'Refresh every 3 seconds';
  if (paused && snapshot) {
    active?.abort();
    active = null;
  }
  if (!paused) refresh();
  status();
});

document.addEventListener('keydown', event => {
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && document.activeElement !== input) {
    event.preventDefault();
    input.focus();
    input.select();
  }
});

const mobile = matchMedia('(max-width: 675px)');
function hint() {
  input.placeholder = mobile.matches
    ? 'Block, transaction or address'
    : 'Block height, hash, transaction ID or address';
}
mobile.addEventListener('change', hint);
hint();

// Retain the preceding explorer route per history entry, including after
// browser Back/Forward. A directly opened detail falls back to Overview.
previous = history.state?.qbitFrom || '';
if (!history.state) history.replaceState({ qbitFrom: '' }, '');
window.addEventListener('hashchange', event => {
  previous = history.state?.qbitFrom ?? (new URL(event.oldURL).hash || '#overview');
  history.replaceState({ qbitFrom: previous }, '');
  navigate();
});
view.addEventListener('click', event => {
  if (previous && event.target.closest('.back') && event.button === 0 &&
      !event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    history.back();
  }
});

navigate();
setInterval(() => {
  if (!paused && !document.hidden) refresh();
}, 3_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !paused) refresh();
});

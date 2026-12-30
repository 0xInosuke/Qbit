'use strict';
const $ = id => document.getElementById(id);
const icon = id => '<svg aria-hidden="true"><use href="#' + id + '"/></svg>';
const escapeText = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const quantity = value => {
  const [whole, fraction] = String(value).split('.');
  const decimals = fraction?.replace(/0+$/, '');
  return Number(whole).toLocaleString('en-US') + (decimals ? '.' + decimals : '');
};
const hash = (value, short = false) => {
  const label = short ? value.slice(0, 9) + '…' + value.slice(-6) : value;
  return '<button class="hash" title="Copy ' + escapeText(value) + '" data-copy="' + escapeText(value) + '">' + escapeText(label) + icon('copy') + '</button>';
};
const transferRow = t => '<div class="tx"><b>' + escapeText(t.from) + ' → ' + escapeText(t.to) + '</b>' +
  hash(t.txid,true) + '<strong>' + quantity(t.amount) + ' Q</strong></div>';
let state, active = 'A', selected = 0, mode = 'send', busy = false, timer;
const node = () => state.nodes.find(n => n.name === active);
const peers = () => node().online ? state.nodes.filter(n => n.name !== active && n.online) : [];
const names = list => list.map(n => n.name).join(' and ');
const countLabel = (count, label) => count + ' ' + label + (count === 1 ? '' : 's');
const work = n => BigInt(n.work);
// Keep the server's source order when candidate branches have equal work.
const bestPeer = list => list.reduce((top, next) => !top || work(next) > work(top) ? next : top, null);
const formatWork = n => work(n).toLocaleString('en-US');
const actionForForm = () => mode === 'send' && $('queue').checked ? 'queue' : mode;
const available = () => (node().availableBalances ?? node().balances)[$('from').selectedIndex];
function updateAvailable() {
  const hasPending = node().pending.length > 0;
  $('availableBalance').hidden = !hasPending;
  $('availableBalance').textContent = 'Available ' + quantity(available()) + ' Q';
  $('max').disabled = Number(available()) === 0;
}
function notice(message) {
  clearTimeout(timer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  timer = setTimeout(() => { $('toast').hidden = true; }, 3600);
}
function showBlock(index) {
  const blocks = node().blocks;
  selected = Math.min(blocks.length - 1, Math.max(index, 0));
  const b = blocks[selected];
  $('previous').disabled = selected === 0;
  $('next').disabled = selected === blocks.length - 1;
  $('latest').disabled = selected === 0;
  const start = Math.max(0, Math.min(selected - 2, blocks.length - 7));
  $('track').innerHTML = blocks.slice(start, start + 7).map((block, i) =>
    '<button data-index="' + (start + i) + '" aria-pressed="' + (block === b) + '">' +
    icon('cube') + '<span>#' + block.height + '<small>' +
    (block.height === 0 ? 'Genesis' : countLabel(block.txCount, 'transaction')) + '</small></span></button>'
  ).join('');
  const track = $('track');
  const current = track.querySelector('[aria-pressed=true]');
  track.scrollLeft = current.offsetLeft - (track.clientWidth - current.offsetWidth) / 2;
  const facts = [
    ['Miner', escapeText(b.miner || '—')], ['Block reward', quantity(b.reward) + ' Q'],
    ['Difficulty', '<span id="bits">' + escapeText(b.bits) + '</span> bits'], ['Block size', quantity(b.bytes) + ' B']
  ];
  $('detail').innerHTML = '<div class="block-id"><b>#' + b.height + '</b> Block hash</div>' + hash(b.hash) +
    '<div class="facts">' + facts.map(([k,v]) => '<div>' + k + '<b>' + v + '</b></div>').join('') + '</div>' +
    '<h3>Transfers</h3>' + (b.transfers.length === 0 ? '<p class="empty">No transfers in this block</p>' :
    b.transfers.map(transferRow).join(''));
}
function setMode(next) {
  mode = next;
  const send = mode === 'send';
  $('formError').hidden = true;
  $('tabSend').setAttribute('aria-pressed', send);
  $('tabMine').setAttribute('aria-pressed', !send);
  $('fields').hidden = !send;
  $('amount').disabled = !send;
  const action = actionForForm();
  const pending = node().pending.length;
  const hints = {
    send: 'ML-DSA-65 · No fee · Mines only this payment.',
    queue: 'ML-DSA-65 · No fee · Use Mine to confirm it later.',
    mine: 'Next block difficulty is ' + node().nextBits + ' bits. ' +
      (pending ? countLabel(pending, 'transaction') + ' pending. The block will include as many as fit.' : 'The mempool is empty. Only the block reward will be issued.')
  };
  const labels = {send:'Sign and send', queue:'Sign and queue', mine:'Mine a block'};
  $('rewardLabel').hidden = action === 'queue';
  $('hint').textContent = hints[action];
  $('submit').textContent = labels[action] + ' · Node ' + active;
}
function showFork(n, others) {
  const online = [n, ...others].sort((a,b) => a.name.localeCompare(b.name));
  const groups = new Map();
  for (const s of online) {
    if (!groups.has(s.tip)) groups.set(s.tip, []);
    groups.get(s.tip).push(s);
  }
  // An ancestor still waiting to sync is not a competing branch.
  const tips = Array.from(groups.values(), group => group[0]).filter(s =>
    !online.some(peer => peer.height > s.height && peer.blocks.some(b => b.hash === s.tip)));
  $('fork').hidden = tips.length < 2;
  if (tips.length < 2) return;

  // Console block summaries run from the tip back to genesis.
  const common = tips[0].blocks.find(b => tips.every(s => s.blocks[s.height - b.height]?.hash === b.hash));
  const best = bestPeer(tips);
  const leaders = tips.filter(s => work(s) === work(best));
  const tied = leaders.length > 1;
  $('forkStatus').textContent = tied ? 'Work tied' : 'More work on ' + names(groups.get(best.tip));
  $('forkRoot').textContent = 'Last common block of competing branches: #' + common.height;
  $('branches').innerHTML = tips.map(s => {
    const group = groups.get(s.tip);
    const label = (group.length > 1 ? 'Nodes ' : 'Node ') + names(group) + ' · #' + s.height;
    return '<li><b>' + escapeText(label) + '</b>' + hash(s.tip,true) +
      '<span>' + formatWork(s) + ' work</span></li>';
  }).join('');
  if (tied) {
    const choices = leaders.filter(s => s.height < 500).map(s => 'node ' + s.name);
    $('forkNext').textContent = 'Nodes keep their branch when work is tied. ' + (choices.length ?
      'Select ' + choices.join(' or ') + ' and mine one block. Then sync the other nodes from the branch with more work.' :
      'The leading branches reached the demo limit. Export the ledgers before restarting.');
  } else if (n.tip !== best.tip) {
    $('forkNext').textContent = 'Select Sync from ' + best.name + ' to update node ' + n.name + '.';
  } else {
    $('forkNext').textContent = 'Switch to ' + names(others.filter(s => s.tip !== n.tip)) +
      ' and sync each node from the leading branch.';
  }
}
function showNetwork(n, others) {
  $('nodes').innerHTML = state.nodes.map(s =>
    '<button data-node="' + s.name + '" aria-pressed="' + (s.name === active) + '">' +
      '<b>Node ' + s.name + '</b><span class="node-height">#' + s.height + '</span>' +
      '<small class="' + (s.online ? 'online' : 'offline') + '">' + (s.online ? 'Online' : 'Offline') +
      ' · ' + s.pending.length + ' pending</small></button>').join('');
  $('networkStatus').textContent = !n.online ? active + ' is offline. You can still mine and sign.' :
    others.length ? active + ' is connected to ' + names(others) : 'All other nodes are offline';
  $('networkStatus').classList.toggle('isolated', !n.online || !others.length);
  $('connectBtn').querySelector('span').textContent = n.online ? 'Disconnect' : 'Reconnect';
  $('connectBtn').classList.toggle('reconnect', !n.online);
  $('connectBtn').title = 'Node ' + active + (n.online ?
    ' will stop syncing and receiving transactions. Its ledger and mempool will stay intact.' : ' will reconnect. Sync blocks and receive transactions manually.');
  const best = bestPeer(others);
  const tiedFork = others.some(s => work(n) === work(s) && s.tip !== n.tip);
  const better = best && work(best) > work(n);
  showFork(n, others);
  $('syncBtn').disabled = !better;
  $('syncBtn').querySelector('span').textContent = !best ? 'Sync blocks' :
    better ? 'Sync from ' + best.name : tiedFork ? 'Fork tied' :
    others.every(s => s.tip === n.tip) ? 'Synced' : 'Ahead';
  $('syncBtn').title = !best ? 'At least two nodes must be online.' :
    others.map(s => 'Node ' + s.name + ' has ' + formatWork(s) + ' units of work').join('. ') +
    '. Only valid chains with more work qualify. Ties keep the local chain.';
}
function showRelay(n, others) {
  const matched = others.filter(s => s.tip === n.tip);
  const localIds = new Set(n.pending.map(tx => tx.txid));
  const missing = new Set(matched.flatMap(s => s.pending.map(tx => tx.txid)).filter(id => !localIds.has(id)));
  $('peerPool').textContent = !n.online ? 'Reconnect to receive transactions' :
    !others.length ? 'Waiting for another node to come online' : !matched.length ? 'Sync two nodes to the same tip first' :
    'Same tip as ' + names(matched) + ' · ' + (missing.size ? countLabel(missing.size, 'new transaction') : 'No new transactions');
  $('relayBtn').disabled = !missing.size;
  $('relayBtn').querySelector('span').textContent = matched.length ? 'Receive from ' + names(matched) : 'Receive transactions';
  $('relayBtn').title = 'Receive transactions from online peers with the same tip. Check signatures and skip duplicates and conflicts.';
}
function render() {
  const n = node(), others = peers();
  $('export').href = '/api/export/' + active;
  $('work').hidden = false;
  showNetwork(n, others);
  $('height').textContent = quantity(n.height);
  $('chainWork').textContent = formatWork(n);
  $('supply').textContent = quantity(n.supply);
  $('tip').innerHTML = hash(n.tip, true);
  $('pendingCount').textContent = n.pending.length;
  $('pending').innerHTML = n.pending.map(transferRow).join('');
  $('poolHint').hidden = !n.pending.length;
  showRelay(n, others);
  updateAvailable();
  $('balanceLabel').textContent = 'Node ' + active + ' · Confirmed';
  $('balances').innerHTML = state.wallets.map((wallet, i) =>
    '<div class="account"><span class="avatar">' + escapeText(wallet.name.charAt(0)) + '</span><div><b>' +
    escapeText(wallet.name) + '</b>' + hash(wallet.address,true) + '</div><strong>' +
    quantity(n.balances[i]) + ' <small>Q</small></strong></div>').join('');
  setMode(mode);
  showBlock(0);
}
const requestTimeoutMs = 30_000;
async function request(action, fields = {}) {
  if (busy) return;
  busy = true;
  $('work').inert = true;
  $('status').textContent = 'Connecting';
  $('status').className = '';
  $('error').hidden = $('formError').hidden = true;
  let connected = false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    const response = await fetch(action ? '/api/action' : '/api/state', action ? {
      signal: controller.signal,
      method:'POST', headers:{'Content-Type':'application/json','X-Qbit':'1'},
      body: JSON.stringify({action, node:active, ...fields})
    } : {cache:'no-store', signal: controller.signal});
    const data = await response.json();
    connected = true;
    if (!response.ok) throw new Error(data.error || 'Action failed. Refresh and try again.');
    if (!state) {
      for (const [id,i] of [['from',0],['to',1],['miner',2]]) {
        for (const w of data.wallets) $(id).add(new Option(w.name, w.name));
        $(id).selectedIndex = i;
      }
    }
    state = data;
    render();
    if (action) {
      const result = {offline:'Node disconnected', online:'Node reconnected', send:'Payment confirmed', queue:'Payment queued', mine:'Block mined', verify:'Chain verified'};
      if (action === 'sync') {
        result.sync = 'Received ' + countLabel(data.receipt.receivedBlocks, 'block') + ' from ' + data.receipt.remote +
          (data.receipt.added ? ' · ' + countLabel(data.receipt.added, 'transaction') + ' requeued' : '') +
          (data.receipt.removed ? ' · Removed ' + countLabel(data.receipt.removed, 'transaction') : '');
      }
      if (action === 'relay') {
        result.relay = 'Received ' + countLabel(data.receipt.added, 'transaction') + ' from ' + data.receipt.remote +
          ' · Skipped ' + countLabel(data.receipt.skipped, 'duplicate or conflicting transaction');
      }
      notice(result[action] + ' · Node ' + active + ' · Height ' + node().height);
    }
  } catch (err) {
    const destination = $(['send','queue','mine'].includes(action) ? 'formError' : 'error');
    destination.hidden = false;
    if (controller.signal.aborted) {
      destination.textContent = action
        ? 'Request timed out. The action may have completed. Refresh and check the node state before trying again.'
        : 'Request timed out. Check that the local server is running, then refresh.';
    } else {
      destination.textContent = connected ? err.message : 'Cannot reach the local server. Check that it is running, then refresh.';
    }
  } finally {
    clearTimeout(timeout);
    $('work').inert = false;
    $('status').textContent = connected ? 'Connected' : 'Disconnected';
    $('status').className = connected ? 'online' : '';
    busy = false;
  }
}
$('nodes').onclick = e => {
  const button = e.target.closest('[data-node]');
  if (button) {
    active = button.dataset.node;
    $('toast').hidden = true;
    $('error').hidden = true;
    render();
  }
};
$('track').onclick = e => {
  const button = e.target.closest('[data-index]');
  if (button) showBlock(Number(button.dataset.index));
};
$('next').onclick = () => showBlock(selected + 1);
$('previous').onclick = () => showBlock(selected - 1);
$('latest').onclick = () => showBlock(0);
$('tabSend').onclick = () => setMode('send');
$('tabMine').onclick = () => setMode('mine');
$('queue').onchange = () => setMode('send');
$('from').onchange = updateAvailable;
$('max').onclick = () => { $('amount').value = available(); };
async function refreshResources() {
  const button = $('refreshResources');
  button.disabled = true;
  try {
    const response = await fetch('/api/resources', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const { rssMiB, cpuSeconds, uptimeSeconds } = await response.json();
    if (![rssMiB, cpuSeconds, uptimeSeconds].every(n => Number.isFinite(n) && n >= 0)) {
      throw new Error();
    }
    $('rss').textContent = rssMiB.toFixed(1) + ' MiB';
    $('cpu').textContent = cpuSeconds.toFixed(2) + ' s';
    $('uptime').textContent = Math.floor(uptimeSeconds).toLocaleString('en-US') + ' s';
    $('resourceMessage').hidden = true;
    $('resourceValues').hidden = false;
  } catch {
    $('resourceValues').hidden = true;
    $('resourceMessage').textContent = 'Resource data unavailable. Try refreshing again.';
    $('resourceMessage').hidden = false;
  } finally {
    button.disabled = false;
  }
}
$('refreshResources').onclick = refreshResources;
$('refreshBtn').onclick = () => request();
$('verifyBtn').onclick = () => request('verify');
$('connectBtn').onclick = () => request(node().online ? 'offline' : 'online');
$('relayBtn').onclick = () => request('relay');
$('syncBtn').onclick = () => {
  const n = node(), other = bestPeer(peers());
  if (!other || work(other) <= work(n)) return;
  if (!other.blocks.some(b => b.hash === n.tip)) {
    const warning = 'Node ' + other.name + ' has more cumulative work (' + formatWork(other) + ' vs. ' + formatWork(n) +
      '). Syncing will replace your branch and change the height from ' + n.height + ' to ' + other.height +
      '. Payments and rewards on your branch may be reversed. The mempool will be checked again. Continue?';
    if (!confirm(warning)) return;
  }
  request('sync');
};
$('transfer').onsubmit = e => {
  e.preventDefault();
  const fields = { miner:$('miner').value };
  if (mode === 'send') {
    Object.assign(fields, {from:$('from').value, to:$('to').value, amount:$('amount').value.trim()});
    if (fields.from === fields.to || Number(fields.amount) <= 0) {
      $('formError').hidden = false;
      $('formError').textContent = fields.from === fields.to ? 'Choose a different recipient.' : 'The amount must be greater than zero.';
      return;
    }
  }
  request(actionForForm(),fields);
};
document.addEventListener('click', async e => {
  const button = e.target.closest('[data-copy]');
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    notice('Copied to clipboard');
  } catch {
    window.prompt('Copy this value', button.dataset.copy);
  }
});
request();
refreshResources();

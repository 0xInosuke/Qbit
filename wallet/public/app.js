'use strict';

(() => {
  // Strip the capability from the URL before rendering. A reload requires the private link.
  function takeSession() {
    const value = /^#session=([0-9a-f]{64})$/.exec(location.hash)?.[1];
    history.replaceState(null, '', '/');
    return value;
  }

  let session = takeSession();
  document.addEventListener('DOMContentLoaded', start, { once: true });

  const amounts = ['spendable', 'pending', 'immature', 'locked'];
  const maxSats = 21_000_000 * 100_000_000;
  const lifetimeMs = 8_000;
  const clockToleranceMs = 1_000;
  const $ = id => document.getElementById(id);
  const number = n => n.toLocaleString('en-US');
  const utc = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  const outpoint = row => row.txid + ':' + row.vout;
  const isCount = n => Number.isSafeInteger(n) && n >= 0;

  function validPayment(row, height) {
    if (!row || !isCount(row.amountSats) || !isCount(row.vout) || !isCount(row.time) ||
        row.time > 0xffffffff || !isCount(row.confirmations) || !/^[a-f0-9]{64}$/.test(row.txid)) {
      return false;
    }
    if (!row.confirmations) return row.status === 'pending' && row.blockHeight === null;
    return row.status === 'confirmed' && isCount(row.blockHeight) &&
      height - row.blockHeight + 1 === row.confirmations;
  }

  function validSnapshot(data) {
    const validLock = typeof data.walletLocked === 'boolean' || (data.stale && data.walletLocked === null);
    return isCount(data.height) && isCount(data.updatedAt) && data.updatedAt <= 8_640_000_000_000_000 &&
      validLock && typeof data.stale === 'boolean' && amounts.every(key => isCount(data[key + 'Sats'])) &&
      Array.isArray(data.receipts) && data.receipts.length <= 50 &&
      data.receipts.every(row => validPayment(row, data.height) && typeof row.address === 'string');
  }

  function validRequest(request, height) {
    if (!request || (request.saved !== undefined && request.saved !== true)) return false;
    const { address, expectedSats, pendingSats, confirmedSats, payments, status } = request;
    if (typeof address !== 'string' || !/^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(address) ||
        !isCount(expectedSats) || !expectedSats || expectedSats > maxSats ||
        !isCount(pendingSats) || !isCount(confirmedSats) || pendingSats + confirmedSats > maxSats ||
        !Array.isArray(payments) || payments.length > 32) return false;

    let confirmed = 0;
    let pending = 0;
    const seen = new Set();
    for (const payment of payments) {
      if (!validPayment(payment, height) || typeof payment.txid !== 'string' ||
          payment.vout > 0xffffffff || payment.blockHeight === 0) return false;
      const key = outpoint(payment);
      if (seen.has(key)) return false;
      seen.add(key);
      if (payment.confirmations) confirmed += payment.amountSats;
      else pending += payment.amountSats;
    }
    if (confirmed !== confirmedSats || pending !== pendingSats) return false;

    // Self-payments and transactions missing from the pool may need review
    // even if the visible outputs match the expected amount.
    if (status === 'review') return true;
    if (!payments.length) return status === 'waiting';
    return payments.length === 1 && payments[0].amountSats === expectedSats && status === payments[0].status;
  }

  function el(tag, className, ...items) {
    const node = document.createElement(tag);
    node.className = className;
    node.append(...items);
    return node;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'icon');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function confirmations(count) {
    return number(count) + ' confirmation' + (count === 1 ? '' : 's');
  }

  function paymentNote(request) {
    switch (request.status) {
      case 'review':
        return 'The wallet could not verify a single matching payment. Review the wallet history. Do not pay again.';
      case 'waiting':
        return 'No active payment found. Check any earlier attempt before sending.';
      case 'pending':
        return 'Payment detected. Waiting for the first confirmation.';
      case 'confirmed': {
        const payment = request.payments[0];
        return 'Block #' + number(payment.blockHeight) + ' · ' + confirmations(payment.confirmations);
      }
    }
  }

  function start() {
    const view = $('view');
    const activity = $('activity');
    const filters = document.querySelectorAll('[data-filter]');
    const refresh = $('refresh');
    const hide = $('hide');
    const receive = $('receive');
    const copy = $('copy-address');
    const destination = $('receive-address');

    let snapshot, active, poll, expiry;
    let conceal = false;
    let filter = 'all';
    let isLive = false;
    let copyGeneration = 0;
    const rolledBack = new Set();

    function amount(node, sats, incoming = false) {
      const fraction = String(sats % 1e8).padStart(8, '0').replace(/0+$/, '');
      const raw = (incoming ? '+' : '') + number(Math.floor(sats / 1e8)) + (fraction ? '.' + fraction : '');
      const value = conceal ? '••••' : raw;
      node.classList.toggle('long', value.length > 5);
      node.classList.toggle('wide', value.length > 9);
      node.replaceChildren(value, ' ', el('span', 'unit', 'QBIT'));
    }

    function resetCopyResult() {
      // Discard any clipboard completion from the previous request or status.
      copyGeneration++;
      $('copy-result').replaceChildren();
    }

    function clearRequest() {
      receive.hidden = true;
      copy.disabled = true;
      resetCopyResult();
      delete receive.dataset.status;
      $('receive-title').textContent = 'Receive';
      for (const key of ['address', 'status', 'expected', 'confirmed', 'pending', 'note']) {
        $('receive-' + key).replaceChildren();
      }
    }

    function showRequest() {
      const request = snapshot?.receive;
      if (!request || !isLive || document.hidden) return clearRequest();
      const { address, saved, status } = request;
      if (destination.textContent !== address) {
        clearRequest();
        destination.textContent = address;
      }
      $('receive-title').textContent = saved ? 'Saved request' : 'Receive';
      for (const name of ['expected', 'confirmed', 'pending']) {
        amount($('receive-' + name), request[name + 'Sats']);
      }
      if (receive.dataset.status !== status) {
        resetCopyResult();
        receive.dataset.status = status;
        $('receive-status').textContent = status[0].toUpperCase() + status.slice(1);
      }
      $('receive-note').textContent = paymentNote(request);
      receive.hidden = false;
      copy.disabled = status === 'review';
    }

    async function copyAddress(event) {
      const address = snapshot?.receive?.address;
      if (!event.isTrusted || !address || snapshot.receive.status === 'review' || !session ||
          document.hidden || !isLive || copy.disabled || receive.hidden ||
          destination.textContent !== address) return;
      const age = Date.now() - snapshot.updatedAt;
      if (age < -clockToleranceMs || age >= lifetimeMs) return stale();

      const generation = ++copyGeneration;
      let message;
      try {
        await navigator.clipboard.writeText(address);
        message = 'Address copied.';
      } catch {
        message = 'Clipboard unavailable. Select the address to copy it manually.';
      }
      if (generation === copyGeneration) $('copy-result').textContent = message;
    }

    function receipt(row) {
      const confirmed = row.status === 'confirmed';
      const mark = el('span', 'mark', icon('receipt'));
      const short = row.txid.slice(0, 7) + '…' + row.txid.slice(-6);
      const label = el('span', 'name', el('strong', '', 'Incoming'), el('small', '', short));
      const status = el('span', 'status', icon(confirmed ? 'check' : 'clock'), confirmed ? 'Confirmed' : 'Pending');
      const coins = el('span', 'amount');
      amount(coins, row.amountSats, true);
      const value = el('span', 'value', coins, el('small', '', confirmations(row.confirmations)));
      const title = el('summary', '', mark, label, status, value, icon('expand'));

      const info = el('dl', 'details');
      for (const [name, text, wide] of [
        ['Transaction ID', row.txid, true],
        ['Receiving address', row.address, true],
        ['Output index', String(row.vout)],
        ['Confirmations', number(row.confirmations)],
        ['Block', confirmed ? '#' + number(row.blockHeight) : 'Pending'],
        ['Wallet time', utc(row.time * 1000), true],
      ]) {
        info.append(el('div', wide ? 'full' : '', el('dt', '', name), el('dd', '', text)));
      }
      const entry = el('details', 'entry ' + row.status, title, info);
      entry.dataset.outpoint = outpoint(row);
      return entry;
    }

    function list() {
      // Concealing amounts or changing the filter must never restore stale rows.
      if (!isLive) {
        const message = el('p', '', 'Receipts will return when the wallet reconnects.');
        message.id = 'empty';
        activity.replaceChildren(message);
        return;
      }
      const rows = snapshot.receipts.filter(row => filter === 'all' || row.status === filter);
      const opened = new Set([...activity.querySelectorAll('[open]')].map(node => node.dataset.outpoint));
      const focus = document.activeElement?.closest('.entry')?.dataset.outpoint;
      let restore;
      const entries = rows.map(row => {
        const node = receipt(row);
        if (opened.has(node.dataset.outpoint)) node.open = true;
        if (focus === node.dataset.outpoint) restore = node.querySelector('summary');
        return node;
      });
      if (!entries.length) {
        const label = filter === 'all' ? 'No receipts yet' : 'No ' + filter + ' receipts';
        const hint = filter === 'all'
          ? 'Incoming QBIT payments will appear here.'
          : 'Choose All to view recent payments.';
        const empty = el('p', '', el('strong', '', label), hint);
        empty.id = 'empty';
        entries.push(empty);
      }
      activity.replaceChildren(...entries);
      restore?.focus({ preventScroll: true });
    }

    function showAmounts() {
      for (const name of amounts) amount($(name), snapshot[name + 'Sats']);
      list();
      showRequest();
    }

    function setState(label, message = '') {
      const state = $('state');
      const notice = $('notice');
      if (state.textContent !== label) state.textContent = label;
      state.dataset.status = label === 'Live' ? 'live' : 'warning';
      if (notice.textContent !== message) notice.textContent = message;
      notice.hidden = !message;
      $('waiting').hidden = true;

      const lock = $('wallet-lock');
      const live = label === 'Live' && !document.hidden;
      for (const button of filters) button.disabled = !live;
      $('rollback').hidden = !live || !rolledBack.size;
      if (live !== isLive) {
        isLive = live;
        if (snapshot) list();
      }
      if (!live) {
        clearRequest();
        delete lock.dataset.locked;
        lock.textContent = 'Unknown';
        return;
      }
      showRequest();
      const locked = snapshot.walletLocked;
      lock.dataset.locked = String(locked);
      lock.replaceChildren(icon(locked ? 'lock' : 'unlock'), locked ? 'Locked' : 'Unlocked');
    }

    function stale() {
      clearTimeout(expiry);
      if (snapshot) {
        setState('Stale', 'Showing last known balances. ' +
          'Signing key status is unknown. Confirmations are unavailable. ' +
          'This page retries automatically while visible. Select Refresh to retry sooner.');
      } else {
        setState('Offline', 'Wallet unavailable. Check the private node and wallet. Retrying automatically.');
      }
    }

    function disconnect() {
      session = undefined;
      clearInterval(poll);
      clearTimeout(expiry);
      active?.abort();
      active = undefined;
      refresh.removeAttribute('aria-busy');
      view.hidden = hide.hidden = refresh.disabled = true;
      snapshot = undefined;
      activity.replaceChildren();
      rolledBack.clear();
      for (const key of [...amounts, 'updated', 'height']) $(key).replaceChildren();
      setState('Disconnected', 'Open the wallet link printed in your terminal to start a private session.');
    }

    function updateRollback(previous, current) {
      const confirmed = new Set(previous?.receipts.filter(row => row.confirmations).map(outpoint));
      const pending = new Set(current.receipts.filter(row => !row.confirmations).map(outpoint));
      for (const key of pending) if (confirmed.has(key)) rolledBack.add(key);
      for (const key of rolledBack) if (!pending.has(key)) rolledBack.delete(key);
      $('rollback').textContent = rolledBack.size
        ? 'A previously confirmed receipt is pending again. Check its confirmations before relying on the payment.'
        : '';
    }

    function render(data) {
      if (!validSnapshot(data)) throw new Error('Invalid snapshot');
      const age = Date.now() - data.updatedAt;
      const expired = data.stale || age >= lifetimeMs || age < -clockToleranceMs;
      if (expired && snapshot) return stale();
      if (!expired && data.receive !== undefined && !validRequest(data.receive, data.height)) {
        throw new Error('Invalid payment request');
      }

      const previous = snapshot;
      // A cached first response can supply balances, never a rollback baseline.
      snapshot = expired ? { ...data, receipts: [], receive: undefined } : data;
      if (!previous || amounts.some(key => previous[key + 'Sats'] !== data[key + 'Sats']) ||
          JSON.stringify(previous.receipts) !== JSON.stringify(data.receipts)) {
        if (!expired) updateRollback(previous, data);
        showAmounts();
      }
      $('height').textContent = number(data.height);
      $('updated').textContent = 'Updated ' + utc(data.updatedAt);
      view.hidden = hide.hidden = false;
      clearTimeout(expiry);
      if (expired) return stale();
      setState('Live');
      expiry = setTimeout(stale, lifetimeMs - age);
    }

    async function update() {
      if (!session || active || document.hidden) return;
      const request = new AbortController();
      active = request;
      const timeout = setTimeout(() => request.abort(), 10_000);
      refresh.setAttribute('aria-busy', 'true');
      try {
        const response = await fetch('/api', {
          headers: { Authorization: 'Bearer ' + session },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          signal: request.signal,
        });
        if (active !== request) return;
        if (response.status === 401 || response.status === 403) return disconnect();
        if (!response.ok) return stale();
        const data = await response.json();
        if (active === request && !request.signal.aborted && !document.hidden) render(data);
      } catch {
        if (active === request) stale();
      } finally {
        clearTimeout(timeout);
        if (active === request) {
          refresh.removeAttribute('aria-busy');
          active = undefined;
        }
      }
    }

    function toggleAmounts() {
      conceal = !conceal;
      hide.setAttribute('aria-pressed', String(conceal));
      const label = (conceal ? 'Show' : 'Hide') + ' amounts';
      hide.title = label;
      hide.setAttribute('aria-label', label);
      hide.replaceChildren(icon(conceal ? 'eye' : 'hide'), el('span', '', label));
      if (snapshot) showAmounts();
    }

    function connect() {
      if (!session) return disconnect();
      refresh.disabled = false;
      poll = setInterval(update, 3_000);
      update();
    }

    for (const button of filters) {
      button.addEventListener('click', () => {
        if (!isLive) return;
        filter = button.dataset.filter;
        for (const other of filters) {
          other.setAttribute('aria-pressed', String(other === button));
        }
        if (snapshot) list();
      });
    }
    copy.addEventListener('click', copyAddress);
    hide.addEventListener('click', toggleAmounts);
    refresh.addEventListener('click', update);
    document.addEventListener('visibilitychange', () => {
      if (!session) return;
      if (!document.hidden) return update();
      active?.abort();
      if (snapshot) stale();
    });
    window.addEventListener('pagehide', disconnect);
    // Pasting the terminal link in this same tab may only change its hash.
    window.addEventListener('hashchange', () => {
      if (!location.hash) return;
      disconnect();
      session = takeSession();
      connect();
    });
    connect();
  }
})();

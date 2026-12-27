import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyReply, verifyReplyTrials } from '../lab/verify-return-reply.mjs';
import { verifyLate } from '../lab/verify-return-late.mjs';
import { verifyArchivedReplySpend } from '../lab/verify-spend.mjs';

function read(name, version = 'v0.12-dev.5') {
  return JSON.parse(readFileSync(new URL(`../evidence/${version}/${name}.json`, import.meta.url)));
}

function row(run, event, id) {
  const rows = run.events.filter(r => r.event === event && (!id || r.id === id));
  assert.equal(rows.length, 1, `Expected one ${event} for ${id ?? 'the trial'}`);
  return rows[0];
}

function trials(check, modes = ['single', 'double']) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of modes) {
      const name = mode + '-' + topology;
      const original = read(name);
      verifyReply(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyReply(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }
      check({ original, vm, name, mode, reject });
    }
  }
}

test('a missing reply leaves the original payment unresolved until the miner sees it', () => {
  trials(({ reject }) => {
    reject(get => get('observe-relay').automatic = true);
    reject(get => get('recheck-relay').retrySuppressed = true);
    reject(get => get('retry-without-reply').replyWithheld = false);
    reject(get => get('retry-without-reply').previewOnly = false);
    reject(get => get('retry-without-reply').explicitRetry = false);
    reject(get => get('retry-without-reply').outboundPaused = false);
    reject(get => get('resume-return').outboundPaused = true);
    for (const event of ['retry-without-reply', 'receipt-pending', 'resume-return']) {
      reject(get => get(event).delivery = 'delivered');
      reject(get => get(event).delivery = 'failed');
      reject((get, { events }) => events.splice(events.indexOf(get(event)), 1));
    }
    reject((get, { events }) => {
      const i = events.indexOf(get('receipt-pending'));
      const j = events.indexOf(get('resume-return'));
      [events[i], events[j]] = [events[j], events[i]];
    });
  });
});

test('the paused link keeps the same miner peer, empty pool and zero transaction bytes', () => {
  trials(({ reject, vm }) => {
    reject(get => get('receipt-pending').samePeer = false);
    for (const field of ['connections', 'sequence', 'pending', 'txReceivedBytes', 'txSentBytes']) {
      reject(get => get('receipt-pending')[field]++);
    }
    for (const field of ['txid', 'signedDigest']) {
      reject(get => get('receipt-pending')[field] = get('relay-received')[field]);
    }
    if (vm) reject(get => get('receipt-pending').channels = [get('ready', 'A').ip]);
    reject((get, { events }) => {
      const [payer] = events.splice(events.indexOf(get('restore-payer')), 1);
      events.splice(events.indexOf(get('receipt-pending')), 0, payer);
    });
  });
});

test('resuming traffic permits neither a second send nor a second debit', () => {
  trials(({ reject }) => {
    for (const event of ['retry-without-reply', 'resume-return', 'relay-sent']) {
      for (const count of [0, 2]) reject(get => get(event).sendCalls = count);
      reject(get => get(event).txid = get('recovered').credit.txid);
      reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
    }
    reject((get, { events }) => events.splice(events.indexOf(get('resume-return')), 0, get('retry-without-reply')));
    reject(get => delete get('relay-sent').replyWithheld);
    reject(get => get('relay-sent').announcement = 'release');
    reject(get => get('relay-received').txReceivedBytes *= 2);
    reject(get => get('relay-received').sequence++);
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'C').wallet.spendableSats -= get('recovered').spend.feeSats);
  });
});

test('the ordinary retry control cannot substitute for a withheld reply in either direction', () => {
  trials(({ original, vm, mode, reject }) => {
    if (mode === 'control') {
      verifyArchivedReplySpend(original, vm, true, false);
      reject(get => get('relay-sent').replyWithheld = true);
      reject(get => get('retry-return').delivery = 'unknown');
    }
    for (const other of ['control', 'single', 'double', 'unknown']) {
      if (mode !== other) assert.throws(() => verifyReply(original, vm, other), assert.AssertionError);
    }
  }, ['control', 'single', 'double']);
});

test('lost reply reports require all four dev.5 sources and independent trial identities', () => {
  trials(({ name, reject, original, vm, mode }) => {
    const prior = read(name, 'v0.12-dev.4');
    verifyLate(prior, vm, mode);
    assert.throws(() => verifyLate(original, vm, mode), assert.AssertionError);
    reject((_, run) => run.source_sha256 = prior.source_sha256);
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/return-gate.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => run.source_sha256[path] = prior.source_sha256[path]);
    }
  }, ['control', 'single', 'double']);
  const ids = verifyReplyTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  for (const donor of [read('control-vm'), read('control-vm', 'v0.12-dev.4')]) {
    const reused = read('double-vm');
    const boot = row(donor, 'ready', 'B').boot;
    for (const event of reused.events) if (event.id === 'B') event.boot = boot;
    verifyReply(reused, true, 'double');
    assert.throws(() => verifyReplyTrials(name => name === 'double-vm' ? reused : read(name)), assert.AssertionError);
  }
});

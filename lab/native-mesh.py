"""Native QBIT regtest: three private Linux VMs with a real wallet payment."""
import argparse
import contextlib
import datetime
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
from accept import Guest, LAB, ROOT, require
from mesh import Hub, IPS

GUEST = ['link.mjs', 'core/test-core.mjs', 'core/keypath.mjs', 'core/bitcoin-rules.mjs',
         'core/relay-cli.mjs', 'core/private-relay.mjs', 'core/relay-transport.mjs', 'lab/native-guest.mjs']
FILES = GUEST + ['lab/native-init.sh', 'lab/native-mesh.py', 'lab/mesh.py',
                 'lab/accept.py', 'lab/create-mesh.mjs', 'lab/archive.py']
DISK_BYTES = 2 * 1024**3


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def hashes():
    return {name: digest(ROOT / name) for name in FILES}


def common(work, binary):
    # Use only a trusted, locally built x86-64 lab binary (ldd can execute code).
    root = work / 'common'
    (root / 'bin').mkdir(parents=True)
    shutil.copy(binary, root / 'bin/qbitd-lab')
    libs = subprocess.check_output(['ldd', binary], text=True)
    require('not found' not in libs, 'missing daemon library')
    for path in re.findall(r'(/[^\s]+) \(0x', libs):
        target = root / path.lstrip('/')
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copy(path, target)
    for name in GUEST:
        target = root / 'qbit' / name
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(ROOT / name, target)
    shutil.copyfile(LAB / 'native-init.sh', root / 'init')
    (root / 'init').chmod(0o755)
    subprocess.run([sys.executable, LAB / 'archive.py', root, work / 'common.cpio'], check=True)


def prepare(work, tools, name):
    overlay = work / name
    overlay.mkdir()
    shutil.copytree(work / 'tls' / name, overlay / 'link')
    if name == 'B':
        # Three legacy paired profiles. Each negative control changes exactly
        # one certificate while the same two private IP addresses stay in use.
        for profile, local, remote in [('pair', 'tls', 'tls'), ('bad-client', 'other', 'tls'),
                                       ('bad-server', 'tls', 'other')]:
            target = overlay / profile
            target.mkdir(mode=0o700)
            for file in ('self.crt', 'self.key'):
                shutil.copy(work / local / 'B' / file, target / file)
            shutil.copy(work / remote / 'A/self.crt', target / 'peer.crt')
            (target / 'link.json').write_text(json.dumps({'host': IPS['B'], 'remote': IPS['A']}))
    (overlay / 'identity').write_text(name)
    (overlay / 'ip').write_text(IPS[name])
    layer = work / (name + '.layer')
    subprocess.run([sys.executable, LAB / 'archive.py', overlay, layer], check=True)
    with (work / (name + '.cpio')).open('xb') as out:
        for part in (tools / 'base.cpio', work / 'common.cpio', layer):
            with part.open('rb') as source:
                shutil.copyfileobj(source, out)
    disk = work / (name + '.img')
    with disk.open('xb') as fresh:
        fresh.truncate(DISK_BYTES)
    subprocess.run([tools / 'mkfs', '-q', '-F', disk], check=True)


def same(first, other):
    for key in ('height', 'tip', 'chainwork', 'pending'):
        require(first[key] == other[key], key + ' mismatch')


def check_pull(result, expected, accepted):
    sync = result['sync']
    require(len(sync['sources']) == len(expected), 'missing peer result')
    for peer, row in zip(expected, sync['sources']):
        count = expected[peer]  # None means powered off.
        require(row['host'] == IPS[peer] and row['ok'] == (count is not None),
                'unexpected peer or availability')
        require(row['received'] == (count or 0) == row['accepted'] + row['duplicate'],
                'incorrect block accounting')
        require((row['bytes'] > 0) == (count is not None), 'unexpected response size')
    require(sync['accepted'] == accepted, 'wrong number of new blocks')


def exercise(work, tools, binary):
    before, daemon = hashes(), digest(binary)
    events = []
    subprocess.run(['node', LAB / 'create-mesh.mjs', work / 'tls', *IPS.values()], check=True)
    subprocess.run(['node', LAB / 'create-mesh.mjs', work / 'other', IPS['A'], IPS['B']], check=True)
    common(work, binary)
    require(digest(work / 'common/bin/qbitd-lab') == daemon, 'daemon copy mismatch')
    for name in IPS:
        prepare(work, tools, name)
    with contextlib.ExitStack() as stack:
        hub = Hub()
        stack.callback(hub.close)
        boots = set()

        def boot(name):
            with hub.connect() as wire:
                vm = Guest(work, tools, name, wire, events)
            stack.callback(vm.close)
            return vm

        def ready(vm, restored=False):
            state = vm.act('ready')
            require(state['boot'] not in boots, 'duplicate Linux boot')
            boots.add(state['boot'])
            others = [ip for name, ip in IPS.items() if name != vm.name]
            require(state['ip'] == IPS[vm.name] and state['peers'] == others, 'wrong links')
            require(state['offline'] == restored, 'unexpected NIC state')
            require(state['node'].startswith('v24.') and state['core'] == 320100, 'wrong binaries')
            return state

        a, b, c = map(boot, IPS)
        initial, receiver, follower = map(ready, (a, b, c))
        require(initial['height'] == initial['pending'] == 0, 'nonempty fresh node')
        same(initial, receiver)
        same(initial, follower)
        first = a.act('mine')
        require(first['height'] == 1, 'wrong initial height')
        pins = b.act('pins')
        same(receiver, pins)
        require(pins['clientRejected'] and pins['serverRejected'] and pins['pairAccepted'],
                'wrong certificate pin or paired-link behavior')
        for vm, expected in [(b, {'A': 1, 'C': 0}), (c, {'A': 1, 'B': 1})]:
            synced = vm.act('pull')
            check_pull(synced, expected, 1)
            same(first, synced)
        same(first, c.act('halt'))

        # This is a disposable public receiving address, never a wallet key.
        require(re.fullmatch(r'qbcrt1z[a-z0-9]+', receiver['recipient']), 'bad recipient')
        paid = a.act('pay ' + receiver['recipient'])
        require(paid['height'] == 102 and paid['pending'] == 0, 'payment not confirmed')
        require(int(paid['chainwork'], 16) > int(first['chainwork'], 16), 'no added work')
        live = b.act('pull')
        check_pull(live, {'A': 101, 'C': None}, 101)
        same(paid, live)

        c = boot('C')
        same(first, ready(c, restored=True))
        rejoined = c.act('rejoin')
        check_pull(rejoined, {'A': 101, 'B': 101}, 101)
        same(paid, rejoined)
        outputs = set()
        for vm in (a, b, c):
            settled = vm.act('pull')
            check_pull(settled, {name: 0 for name in IPS if name != vm.name}, 0)
            same(paid, settled)
            checked = vm.act('verify')
            same(paid, checked)
            require(checked['verified'] and checked['txid'] == paid['txid'], 'wrong transaction')
            outputs.add((checked['utxoHash'], checked['vout'], checked['script'], checked['valueSats']))
        require(len(outputs) == 1, 'inconsistent UTXO')
        for vm in (c, b, a):
            same(paid, vm.act('halt'))

    require(before == hashes() and digest(binary) == daemon, 'test sources changed during run')
    return {
        'result': 'pass', 'completed_utc': datetime.datetime.now(datetime.UTC).isoformat(),
        'topology': 'Three QEMU TCG Linux VMs on one host, isolated socketpair Ethernet',
        'transport': 'Mutual TLS with pinned private peers; P2P disabled; RPC on guest loopback',
        'independent_ext4_bytes_each': DISK_BYTES, 'all_guests_powered_off': True,
        'source_sha256': before, 'daemon_sha256': daemon, 'events': events,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    require(not args.report.exists(), 'use a fresh report filename')
    with tempfile.TemporaryDirectory(prefix='qbit-native-mesh-') as directory:
        report = exercise(Path(directory), args.tools.resolve(), args.binary.resolve())
    with args.report.open('x') as out:
        json.dump(report, out, indent=2)
        out.write('\n')
    print('PASS', args.report)

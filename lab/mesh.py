"""Three Linux VMs on a private Ethernet hub. No TCP listener or host network."""
import argparse
import contextlib
import datetime
import hashlib
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading

sys.dont_write_bytecode = True
from accept import CORE_FILES, LAB, ROOT, Guest, prepare, require, same

IPS = {'A': '10.17.17.1', 'B': '10.17.17.2', 'C': '10.17.17.3'}
GUEST = 'lab/mesh-guest.mjs'
FILES = CORE_FILES + [GUEST, 'lab/guest-init.sh', 'lab/accept.py', 'lab/mesh.py',
                      'lab/archive.py', 'lab/create-mesh.mjs', 'lab/fixtures.mjs']


def hashes():
    return {f: hashlib.sha256((ROOT / f).read_bytes()).hexdigest() for f in FILES}


class Hub:
    """One anonymous socketpair per boot. Only complete Ethernet frames cross wires."""

    def __init__(self):
        self.lock = threading.Lock()
        self.ports = set()
        self.threads = []
        self.errors = []

    def connect(self):
        port, wire = socket.socketpair()
        with self.lock:
            self.ports.add(port)
        task = threading.Thread(target=self.forward, args=(port,), daemon=True)
        self.threads.append(task)
        task.start()
        return wire

    def forward(self, port):
        # QEMU stream socket packets start with a 4-byte big-endian length.
        buf = bytearray()
        try:
            while data := port.recv(65536):
                buf.extend(data)
                while len(buf) >= 4:
                    size = int.from_bytes(buf[:4], 'big')
                    require(14 <= size <= 65536, 'invalid Ethernet frame size')
                    if len(buf) < size + 4:
                        break
                    packet = buf[:size + 4]
                    del buf[:size + 4]
                    with self.lock:
                        for other in self.ports - {port}:
                            # A VM can shut down between recv() and sendall().
                            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                                other.sendall(packet)
        except ConnectionResetError:
            pass
        except Exception as exc:
            self.errors.append(exc)
        finally:
            with self.lock:
                self.ports.remove(port)
                port.close()

    def close(self):
        # Guest processes are reaped first. Their fds close the other end.
        for task in self.threads:
            task.join(timeout=5)
            require(not task.is_alive(), 'hub did not stop')
        require(not self.errors, f'hub forwarding failed: {self.errors}')


def check_sync(stage, expected):
    # expected maps peer ID to verified suffix length, or None for an offline peer.
    sync = stage['sync']
    valid = sum(n is not None for n in expected.values())
    require(sync['validSources'] == valid and sync['failedSources'] == len(expected) - valid,
            'unexpected number of sources')
    require(sync['mode'] == 'delta' and sync['receivedBlocks'] == sum(n or 0 for n in expected.values()),
            'incorrect incremental transfer')
    require(len(sync['sources']) == len(expected), 'missing source results')
    for row, (name, count) in zip(sync['sources'], expected.items()):
        require(row['endpoint'] == IPS[name] + ':4718' and row['ok'] == (count is not None),
                'source result mismatches its endpoint')
        if count is not None:
            require(row['mode'] == 'delta' and row['receivedBlocks'] == count, 'wrong suffix')
            for field in ('height', 'work', 'tip'):
                require(row[field] == stage[field], 'verified remote disagrees with local tip')


def exercise(work, tools):
    before = hashes()
    events = []
    subprocess.run(['node', LAB / 'create-mesh.mjs', work / 'tls', *IPS.values()], check=True)
    subprocess.run(['node', LAB / 'fixtures.mjs', work, '--relay'], check=True)
    payment = hashlib.sha256((work / 'A.qtx').read_bytes()).hexdigest()
    for name, ip in IPS.items():
        prepare(work, tools, name, True, address=ip, guest=GUEST)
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
            require(state['ip'] == IPS[vm.name] and state['peers'] == others, 'wrong link directory')
            require(state['offline'] == restored, 'unexpected interface state')
            require(state['suppliedLedger'] == state['suppliedPayment'] == (vm.name == 'A'),
                    'unexpected provisioning')
            return state

        a, b, c = map(boot, IPS)
        first = ready(a)
        require(first['height'] == 2 and first['balances'] == ['50', '50', '0'], 'bad seed')
        require(ready(b)['empty'] and ready(c)['empty'], 'B and C must start empty')
        same(first, a.act('serve'))
        for node, sources in [(b, {'A': 2}), (c, {'A': 2, 'B': 2})]:
            joined = node.act('join')
            same(first, joined)
            check_sync(joined, sources)
            require(joined['pending'] == 0, 'payment arrived too early')

        # Halt awaits clean QEMU termination. C cannot supply either following pull.
        same(first, c.act('halt'))
        offer = a.act('offer')
        received = b.act('receive')
        check_sync(received, {'C': None, 'A': 0})
        require(received['sync']['relayAdded'] == 1, 'payment not relayed')
        for state in [offer, received]:
            same(first, state)
            require(state['pendingSHA256'] == [payment], 'signed transaction changed')

        winner = b.act('settle')
        require(winner['height'] == 3 and winner['work'] == '12288' and
                winner['balances'] == ['43', '57', '50'], 'unexpected payment outcome')
        confirmed = a.act('confirm')
        check_sync(confirmed, {'C': None, 'B': 1})
        same(winner, confirmed)

        c = boot('C')
        same(first, ready(c, restored=True))
        rejoined = c.act('rejoin')
        check_sync(rejoined, {'A': 1, 'B': 1})
        same(winner, rejoined)
        for state in (winner, confirmed, rejoined):
            require(state['pending'] == 0 and state['minedSHA256'] == [payment],
                    'missing payment or uncleared pending transfer')

        for vm in (a, b, c):
            checked = vm.act('compare')
            same(winner, checked)
            expected_tips = {ip: winner['tip'] for name, ip in IPS.items() if name != vm.name}
            require(checked['remoteTips'] == expected_tips, 'incomplete cross-check')
        for vm in (c, b, a):
            same(winner, vm.act('halt'))
    require(hashes() == before, 'test sources changed during the run')
    return {
        'result': 'pass', 'completed_utc': datetime.datetime.now(datetime.UTC).isoformat(),
        'topology': '3 Debian Linux VMs, independent ext4 disks, one physical host, isolated Ethernet hub',
        'transport': 'TLS 1.3, mutual pinned certificates',
        'source_sha256': before, 'paymentSHA256': payment, 'events': events,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('tools', type=Path)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    require(not args.report.exists(), 'use a fresh output filename')
    with tempfile.TemporaryDirectory(prefix='qbit-mesh-') as work:
        report = exercise(Path(work), args.tools.resolve())
    with args.report.open('x') as out:
        json.dump(report, out, ensure_ascii=False, indent=2)
        out.write('\n')
    print('PASS', args.report)

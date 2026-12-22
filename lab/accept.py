"""Boot two independent Linux guests; no tap, Internet, host mounts or port forwarding."""
import argparse
import contextlib
import datetime
import hashlib
import json
from pathlib import Path
import queue
import shutil
import socket
import subprocess
import sys
import tempfile
import threading

LAB = Path(__file__).resolve().parent
ROOT = LAB.parent
CORE_FILES = ['chain.mjs', 'difficulty.mjs', 'link.mjs', 'mempool.mjs', 'peer.mjs',
              'store.mjs', 'sync.mjs', 'wallet.mjs']
FILES = CORE_FILES + ['lab/guest.mjs']
IPS = {'A': '10.17.17.1', 'B': '10.17.17.2'}


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def prepare(work, tools, name, relay, *, address=None, guest='lab/guest.mjs'):
    overlay = work / name
    overlay.mkdir()
    (overlay / 'qbit/lab').mkdir(parents=True)
    for path in CORE_FILES:
        shutil.copyfile(ROOT / path, overlay / 'qbit' / path)
    shutil.copyfile(ROOT / guest, overlay / 'qbit/lab/guest.mjs')
    # Never include the other guest's TLS private key or initial ledger.
    shutil.copytree(work / 'tls' / name, overlay / 'link')
    shutil.copyfile(LAB / 'guest-init.sh', overlay / 'init')
    (overlay / 'init').chmod(0o755)
    (overlay / 'identity').write_text(name)
    (overlay / 'ip').write_text(address or IPS[name])
    shutil.copyfile(work / 'addresses.json', overlay / 'addresses.json')
    if not relay or name == 'A':
        shutil.copyfile(work / (name + '.qtx'), overlay / 'fork.qtx')
    if name == 'A':
        shutil.copyfile(work / 'seed.json', overlay / 'seed.json')
    layer = work / (name + '.layer')
    subprocess.run([sys.executable, LAB / 'archive.py', overlay, layer], check=True)
    with (work / (name + '.cpio')).open('xb') as out:
        for part in (tools / 'base.cpio', layer):
            with part.open('rb') as source:
                shutil.copyfileobj(source, out)
    disk = work / (name + '.img')
    with disk.open('xb') as fresh:
        fresh.truncate(64 * 1024 * 1024)
    subprocess.run([tools / 'mkfs', '-q', '-F', disk], check=True)


class Guest:
    def __init__(self, work, tools, name, wire, events):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        fd = wire.fileno()
        mac = '52:54:00:12:34:' + {'A': '01', 'B': '02', 'C': '03'}[name]
        self.vm = subprocess.Popen([
            tools / 'qemu', '-initrd', work / (name + '.cpio'),
            '-append', 'console=ttyS0 quiet panic=1',
            '-netdev', f'socket,id=n1,fd={fd}', '-device',
            'virtio-net-pci,netdev=n1,romfile=,mac=' + mac,
            '-drive', f'file={work}/{name}.img,format=raw,if=virtio',
        ], pass_fds=(fd,), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
           stderr=subprocess.STDOUT, text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.vm.stdout:
            print(self.name, line.rstrip(), file=sys.stderr, flush=True)
            if line.startswith('QBIT '):
                self.lines.put(json.loads(line[5:]))
        self.lines.put(None)

    def act(self, event):
        if event != 'ready':
            self.vm.stdin.write(event + '\n')
            self.vm.stdin.flush()
        result = self.lines.get(timeout=150)
        require(result and result['id'] == self.name and result['event'] == event,
                f'{self.name}: expected {event}, got {result}')
        self.events.append(result)
        if event == 'halt':
            require(self.vm.wait(timeout=30) == 0, 'VM did not power off cleanly')
        return result

    def close(self):
        if self.vm.poll() is None:
            self.vm.kill()
        self.vm.wait()


def same(a, b):
    for field in ['height', 'work', 'tip', 'balances']:
        require(a[field] == b[field], f'{field} mismatch')


def check_delta(status, count):
    require(status['sync'] == {'mode': 'delta', 'receivedBlocks': count},
            f"expected {count} incremental blocks, got {status['sync']}")


def relay_case(a, b, reboot, first, empty, digest):
    require(first['suppliedPayment'] and not empty['suppliedPayment'], 'relay fixture leaked')
    require('pendingSHA256' not in empty, 'B already had a pool')
    offered = a.act('offer')
    same(first, offered)
    received = b.act('receive')
    same(first, received)
    check_delta(received, 2)
    b, recovered = reboot(b, received)
    require(not recovered['suppliedPayment'], 'B received a payment file on reboot')
    restored = b.act('restore')
    require(restored['offline'], 'network still up during recovery')
    same(first, restored)
    for stage in [offered, received, recovered, restored]:
        require(stage['pendingSHA256'] == [digest], 'missing or altered signed payment')
    mined = b.act('settle')
    require(mined['height'] == 3 and mined['balances'] == ['43', '57', '50'],
            'unexpected balances after relay')
    confirmed = a.act('confirm')
    check_delta(confirmed, 1)
    same(mined, confirmed)
    for stage in [mined, confirmed]:
        require(stage['pending'] == 0 and not stage['pendingSHA256'], 'confirmed payment left in pool')
        require(stage['minedSHA256'] == [digest], 'block does not contain the relayed payment')
    return b, mined


def exercise(tools, work, retarget, relay):
    events = []
    subprocess.run(['sh', LAB / 'create-link.sh', work / 'tls', *IPS.values()], check=True)
    subprocess.run(['node', LAB / 'fixtures.mjs', work] + (['--relay'] if relay else []), check=True)
    for name in IPS:
        prepare(work, tools, name, relay)
    with contextlib.ExitStack() as stack:
        left, right = socket.socketpair()
        stack.callback(left.close)
        stack.callback(right.close)

        def boot(name, wire):
            guest = Guest(work, tools, name, wire, events)
            stack.callback(guest.close)
            return guest

        def reboot(b, previous):
            same(previous, b.act('halt'))
            b = boot('B', right)
            recovered = b.act('ready')
            require(recovered['boot'] not in {first['boot'], empty['boot']}, 'no new Linux boot')
            same(recovered, previous)
            return b, recovered

        a, b = boot('A', left), boot('B', right)
        first, empty = a.act('ready'), b.act('ready')
        require(empty['empty'] and first['boot'] != empty['boot'], 'two separate hosts required')
        require(first['balances'] == ['50', '50', '0'], 'unexpected starting balance')
        if relay:
            digest = hashlib.sha256((work / 'A.qtx').read_bytes()).hexdigest()
            b, winner = relay_case(a, b, reboot, first, empty, digest)
        else:
            same(first, a.act('serve'))
            joined = b.act('join')
            same(first, joined)
            check_delta(joined, 2)
            same(first, b.act('partition'))
            fork_a, fork_b = a.act('fork'), b.act('fork')
            require(fork_a['tip'] != fork_b['tip'] and fork_a['height'] == fork_b['height'] == 3,
                    'missing competing branches')
            require(fork_a['balances'] == ['43', '107', '0'], 'incorrect A branch')
            require(fork_b['balances'] == ['39', '50', '61'], 'incorrect B branch')
            if retarget:
                winner, fork_b = a.act('grow'), b.act('grow')
                require(winner['height'] == 11 and winner['tipBits'] == 13 and
                        fork_b['height'] == 12 and fork_b['tipBits'] == 11, 'wrong difficulty retarget')
                require(winner['work'] == '49152' and fork_b['work'] == '45056', 'wrong work comparison')
                require(winner['balances'] == ['43', '507', '0'] and
                        fork_b['balances'] == ['39', '50', '511'], 'wrong extended branch balances')
            else:
                winner = a.act('extend')
                require(winner['balances'] == ['43', '157', '0'], 'wrong winning branch')
            require(int(winner['work']) > int(fork_b['work']), 'chain did not accrue sufficient work')
            b, _ = reboot(b, fork_b)
            rejoined = b.act('rejoin')
            same(winner, rejoined)
            require(rejoined['pending'] == 0, 'conflicting transaction returned to pool')
            require(winner['height'] - 2 <= rejoined['sync']['receivedBlocks'] <= winner['height'],
                    'invalid fork transfer count')
        same(winner, a.act('compare'))
        same(winner, b.act('compare'))
        same(winner, b.act('halt'))
        same(winner, a.act('halt'))
    return {
        'retarget_with_synthetic_timestamps': retarget, 'relay': relay,
        'result': 'pass', 'completed_utc': datetime.datetime.now(datetime.UTC).isoformat(),
        'topology': '2 Debian Linux VMs, independent ext4 disks, one physical host, isolated socketpair',
        'transport': 'TLS 1.3, mutual pinned certificates',
        'source_sha256': {f: hashlib.sha256((ROOT / f).read_bytes()).hexdigest() for f in FILES},
        'events': events,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('tools', type=Path)
    parser.add_argument('report', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--retarget', action='store_true')
    mode.add_argument('--relay', action='store_true')
    args = parser.parse_args()
    require(not args.report.exists(), 'use a fresh output filename')
    with tempfile.TemporaryDirectory(prefix='qbit-vm-') as work:
        report = exercise(args.tools.resolve(), Path(work), args.retarget, args.relay)
    with args.report.open('x') as out:
        json.dump(report, out, ensure_ascii=False, indent=2)
        out.write('\n')
    print('PASS', args.report)

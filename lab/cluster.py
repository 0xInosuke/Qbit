"""Shared host-side runner for isolated native QBIT lab guests."""
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

sys.dont_write_bytecode = True
from accept import Guest, LAB, ROOT, require
from mesh import Hub, IPS


def utc():
    return datetime.datetime.now(datetime.UTC).isoformat()


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def save(path, data):
    temp = path.with_suffix('.partial')
    with temp.open('x') as out:
        json.dump(data, out, indent=2)
        out.write('\n')
        out.flush()
        os.fsync(out.fileno())
    temp.replace(path)


def same(a, b):
    for key in ('tip', 'height', 'chainwork', 'pending'):
        require(a[key] == b[key], 'inconsistent ' + key)


class Cluster:
    def __init__(self, tools, binary, guest, extra, report):
        self.tools, self.binary, self.report = tools.resolve(), binary.resolve(), report.resolve()
        self.guest = guest
        self.modules = ['link.mjs', guest, *extra]
        self.files = self.modules + ['lab/cluster.py', 'lab/accept.py', 'lab/mesh.py',
                                    'lab/native-init.sh', 'lab/archive.py', 'lab/create-mesh.mjs',
                                    str(Path(sys.argv[0]).resolve().relative_to(ROOT))]
        self.events = []
        self.boots = set()
        self.started = utc()
        self.daemon = digest(self.binary)
        self.hashes = self.source_hashes()
        self.stack = contextlib.ExitStack()

    def source_hashes(self):
        return {name: digest(ROOT / name) for name in self.files}

    def __enter__(self):
        require(not self.report.exists(), 'use a fresh report')
        try:
            self.work = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='qbit-guests-')))
            self.prepare()
            self.hub = Hub()
            self.stack.callback(self.hub.close)
            return self
        except BaseException:
            self.stack.close()
            raise

    def prepare(self):
        work = self.work
        subprocess.run(['node', LAB / 'create-mesh.mjs', work / 'tls', *IPS.values()], check=True)
        common = work / 'common'
        (common / 'bin').mkdir(parents=True)
        # A fixed guest path. Only run ldd on a trusted local lab executable.
        shutil.copy(self.binary, common / 'bin/qbitd')
        require(digest(common / 'bin/qbitd') == self.daemon, 'daemon copy differs')
        libs = subprocess.check_output(['ldd', self.binary], text=True)
        require('not found' not in libs, 'missing runtime library')
        for name in re.findall(r'(/[^\s]+) \(0x', libs):
            dest = common / name.lstrip('/')
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(name, dest)
        for source in self.modules:
            # The existing init script has a fixed entry point.
            target = 'lab/native-guest.mjs' if source == self.guest else source
            dest = common / 'qbit' / target
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / source, dest)
        shutil.copyfile(LAB / 'native-init.sh', common / 'init')
        (common / 'init').chmod(0o755)
        subprocess.run([sys.executable, LAB / 'archive.py', common, work / 'common.cpio'], check=True)
        for name, ip in IPS.items():
            overlay = work / name
            overlay.mkdir()
            shutil.copytree(work / 'tls' / name, overlay / 'link')
            (overlay / 'identity').write_text(name)
            (overlay / 'ip').write_text(ip)
            layer = work / (name + '.layer')
            subprocess.run([sys.executable, LAB / 'archive.py', overlay, layer], check=True)
            with (work / (name + '.cpio')).open('xb') as out:
                for part in (self.tools / 'base.cpio', work / 'common.cpio', layer):
                    with part.open('rb') as source:
                        shutil.copyfileobj(source, out)
            disk = work / (name + '.img')
            with disk.open('xb') as image:
                image.truncate(2 * 1024**3)
            subprocess.run([self.tools / 'mkfs', '-q', '-F', disk], check=True)

    def boot(self, name):
        with self.hub.connect() as wire:
            vm = Guest(self.work, self.tools, name, wire, self.events)
        self.stack.callback(vm.close)
        return vm

    def ready(self, vm, restored=False):
        row = vm.act('ready')
        require(row['boot'] not in self.boots, 'reused boot ID')
        self.boots.add(row['boot'])
        require(row['offline'] == restored, 'unexpected NIC state')
        require(row['ip'] == IPS[vm.name], 'unexpected IP')
        require(row['peers'] == [ip for ip in IPS.values() if ip != row['ip']], 'unexpected pins')
        require(row['node'].startswith('v24.') and row['core'] == 320100, 'unexpected runtime')
        return row

    def __exit__(self, kind, value, trace):
        self.stack.close()
        if kind is None:
            require(self.hashes == self.source_hashes() and digest(self.binary) == self.daemon,
                    'test inputs changed during execution')
            require(self.boots == {e['boot'] for e in self.events if e['event'] == 'halt'
                                   and e.get('daemonStopped')}, 'missing clean shutdown')
            save(self.report, dict(result='pass', started_utc=self.started, completed_utc=utc(),
                 topology='Three QEMU TCG Linux guests on one host, private socketpair Ethernet',
                 daemon_sha256=self.daemon, source_sha256=self.hashes, events=self.events,
                 all_guests_powered_off=True))

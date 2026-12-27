"""Core v0.9 end-to-end test. Only authenticated wire peers carry payments."""
import argparse
from pathlib import Path
import sys
sys.dont_write_bytecode = True
import shutil
import subprocess
from cluster import Cluster, require, same, IPS, LAB


class WireCluster(Cluster):
    def prepare(self):
        super().prepare()
        alt = self.work / 'alternate'
        subprocess.run(['node', LAB / 'create-mesh.mjs', alt, *IPS.values()], check=True)
        layer = self.work / 'controls'
        for case in ('bad-client', 'bad-server'):
            target = layer / case
            shutil.copytree(self.work / 'tls/A', target)
            files = ('self.crt', 'self.key') if case == 'bad-client' else ('peer-0.crt',)
            for file in files:
                shutil.copy(alt / 'A' / file, target / file)
        archive = self.work / 'controls.cpio'
        subprocess.run([sys.executable, LAB / 'archive.py', layer, archive], check=True)
        with (self.work / 'A.cpio').open('ab') as image, archive.open('rb') as source:
            shutil.copyfileobj(source, image)


def run(args):
    modules = ['core/wire-links.mjs', 'core/p2p-node.mjs', 'core/qbit-p2p-32.1.patch']
    with WireCluster(args.tools, args.binary, 'lab/wire-guest.mjs', modules, args.report) as lab:
        b = lab.boot('B')
        miner = lab.ready(b)
        a = lab.boot('A')
        initial = lab.ready(a)
        pins = b.act('pins')
        require(initial['pinControls'] and pins['clientRejected'] and pins['serverRejected'],
                'pin control failed')
        c = lab.boot('C')
        buyer = lab.ready(c)
        nodes = (a, b, c)
        same(initial, miner)
        same(initial, buyer)
        funded = a.act('fund')
        require(funded['height'] == 101, 'funding failed')
        for vm in nodes:
            same(funded, vm.act('connected'))
        sent = a.act('send ' + buyer['recipient'])
        require(sent['pending'] == 1 and sent['feeSats'] == 2 * sent['vsize'], 'unexpected payment')
        pending = [vm.act('pending') for vm in reversed(nodes)]
        for row in pending:
            same(sent, row)
            require(row['txid'] == sent['txid'], 'different pending transaction')
        dest, middle, source = pending
        require(source['sent'] == middle['received'] > 0 and middle['sent'] == dest['received'] > 0,
                'missing peer traffic on one hop')
        require(dest['sent'] == source['received'] == 0, 'unexpected reverse transaction')
        confirmed = b.act('mine 1')
        require(confirmed['height'] == 102 and confirmed['pending'] == 0, 'not confirmed by B')

        def audit(target):
            digests = set()
            for vm in nodes:
                check = vm.act('audit ' + str(target['height']))
                same(target, check)
                require(check['verified'] and check['txid'] == sent['txid'], 'transaction mismatch')
                digests.add(check['utxoHash'])
            require(len(digests) == 1, 'UTXO mismatch')

        audit(confirmed)
        fork = c.act('split')
        winner = b.act('mine 3')
        require(fork['height'] == 103 and winner['height'] == 105, 'unexpected fork')
        require(int(winner['chainwork'], 16) > int(fork['chainwork'], 16), 'missing work')
        same(winner, c.act('return'))
        audit(winner)
        for vm in reversed(nodes):
            same(winner, vm.act('halt'))
    print('PASS', args.report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    run(parser.parse_args())

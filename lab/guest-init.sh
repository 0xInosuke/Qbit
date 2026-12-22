#!/bin/sh
set -e
. /setup
stty -echo
mount -t ext4 /dev/vda /data
hostname "qbit-$(cat /identity)"
ip addr add "$(cat /ip)/24" dev eth0
# A restored node must first inspect its ledger while still partitioned.
if [ -f /data/ledger.json ]; then ip link set eth0 down; fi
cd /qbit
node /qbit/lab/guest.mjs || echo 'QBIT_GUEST_ERROR'
sync
umount /data
poweroff -f

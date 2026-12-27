#!/bin/sh
set -e
. /setup
stty -echo
mount -t ext4 /dev/vda /data
hostname "qbit-$(cat /identity)"
ip addr add "$(cat /ip)/24" dev eth0
# The returning node must report its old tip from disk before serving any traffic.
if [ -d /data/regtest ]; then ip link set eth0 down; fi
cd /qbit
node /qbit/lab/native-guest.mjs || echo 'QBIT_GUEST_ERROR'
sync
umount /data
poweroff -f

#!/bin/bash
# Build a local Linux initramfs and launchers using trusted Debian 13 packages.
# All generated files stay inside a NEW output directory. No downloads or sudo.
set -euo pipefail
if [[ $# != 1 ]]; then
  echo "Usage: bash build-base.sh NEW_TOOLS_DIR" >&2
  exit 2
fi
src="$(cd "$(dirname "$0")" && pwd)"
root="$(realpath "${DEBIAN_ROOT:-/}")"
node="$(realpath "${NODE_BINARY:-$(command -v node)}")"
fail() { echo "$*" >&2; exit 1; }
[[ $(uname -m) = x86_64 ]] || fail "Use an x86_64 Linux host."
[[ -f "$src/archive.py" ]] || fail "archive.py must be next to build-base.sh."
if [[ -z "${KVER:-}" ]]; then
  KVER=$(find "$root/boot" -maxdepth 1 -name 'vmlinuz-*-cloud-amd64' -printf '%f\n' | sort -V | tail -1)
  KVER=${KVER#vmlinuz-}
fi
[[ $KVER =~ ^[0-9a-zA-Z.+~-]+-cloud-amd64$ ]] || fail "Set KVER to the installed Debian cloud-amd64 kernel version."
kernel="$root/boot/vmlinuz-$KVER"
modules="$root/usr/lib/modules/$KVER/kernel"
for item in "$kernel" "$root/usr/share/seabios/bios.bin" "$root/usr/share/qemu/linuxboot_dma.bin" \
  "$root/usr/bin/qemu-system-x86_64" "$root/usr/sbin/mke2fs" "$root/etc/mke2fs.conf" \
  "$root/usr/bin/busybox"; do
  [[ -r "$item" ]] || fail "Missing or unreadable file $item"
done
[[ -d "$modules" ]] || fail "Missing matching kernel modules."
if readelf -l "$root/usr/bin/busybox" | grep 'Requesting program interpreter' >/dev/null; then
  fail "Install busybox-static instead of a dynamically linked busybox."
fi
"$node" -e 'if (!process.versions.node.startsWith("24.")) process.exit(1);
  require("node:crypto").generateKeyPairSync("ml-dsa-65")' || fail "Node 24 with ML-DSA-65 is required."

mkdir -- "$1"
cd -- "$1"
cp "$src/archive.py" archive.py
chmod +x archive.py
cp "$kernel" vmlinuz
mkdir -p root/{bin,dev,sys,proc,run,tmp,etc,mods,data}
cp "$root/usr/bin/busybox" root/bin/busybox
while IFS= read -r applet; do
  [[ $applet = busybox ]] || ln -s busybox "root/bin/$applet"
done < <(root/bin/busybox --list)
cp "$node" root/bin/node
ldd "$node" > node-libraries.txt
if grep -q 'not found' node-libraries.txt; then fail "Missing Node library."; fi
while IFS= read -r dep; do
  mkdir -p "root$(dirname "$dep")"
  cp -L "$dep" "root$dep"
done < <(grep -oE '/[^ ]+' node-libraries.txt)
for mod in virtio-rng failover net_failover virtio_net virtio_blk; do
  file=$(find "$modules" -name "$mod.ko*" -print -quit)
  case "$file" in
    *.ko.xz) xz -dc "$file" ;;
    *.ko.zst) zstd -dc "$file" ;;
    *.ko) cat "$file" ;;
    *) fail "Cannot find module $mod for $KVER" ;;
  esac > "root/mods/$mod.ko"
done
cat > root/setup <<'SETUP'
#!/bin/sh
export PATH=/bin
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
for mod in virtio-rng failover net_failover virtio_net virtio_blk; do
 insmod /mods/$mod.ko
done
ip link set lo up
ip link set eth0 up
SETUP
chmod +x root/setup
echo '127.0.0.1 localhost' > root/etc/hosts
python3 archive.py root base.cpio --dev
# Only the launchers need host-side package paths. Nothing from the host is
# shared with guests except the kernel, generated initramfs and test disks.
printf '%s\n' "$root" > debian-root
cat > qemu <<'QEMU'
#!/bin/sh
set -eu
dir=$(dirname "$(realpath "$0")")
root=$(cat "$dir/debian-root")
export LD_LIBRARY_PATH="$root/usr/lib/x86_64-linux-gnu"
export QEMU_MODULE_DIR="$LD_LIBRARY_PATH/qemu"
exec "$root/usr/bin/qemu-system-x86_64" -L "$root/usr/share/qemu" \
  -bios "$root/usr/share/seabios/bios.bin" -kernel "$dir/vmlinuz" \
  -machine pc,accel=tcg -cpu max -smp 1 -m 1024 -nodefaults -display none \
  -serial stdio -no-reboot -device virtio-rng-pci "$@"
QEMU
cat > mkfs <<'MKFS'
#!/bin/sh
set -eu
dir=$(dirname "$(realpath "$0")")
root=$(cat "$dir/debian-root")
export LD_LIBRARY_PATH="$root/usr/lib/x86_64-linux-gnu"
export MKE2FS_CONFIG="$root/etc/mke2fs.conf"
exec "$root/usr/sbin/mke2fs" -t ext4 "$@"
MKFS
chmod +x mkfs qemu
./qemu --version
./mkfs -V
echo "Ready: $PWD (Debian $KVER, $("$node" --version))"

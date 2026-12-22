# Set up the isolated Qbit test environment

Run two or three independent Linux virtual machines (VMs) on one x86_64 computer. Each guest has its own kernel, boot ID, memory, virtual network interface and ext4 test disk. QEMU uses TCG software emulation. It requires no KVM, administrator privileges, TAP interfaces or public ports. All guests share one physical host, so these tests do not cover failures of racks, physical switches or the host itself.

## Build the base image

Use Debian 13 on x86_64. Allow at least 4 GiB of memory and 2 GiB of free disk space for the build. Prepare these dependencies.

- Python 3.12 or later, Bash, coreutils, findutils, grep, binutils, xz-utils and zstd.
- The official Debian packages `qemu-system-x86`, `qemu-system-common`, `qemu-system-data`, `seabios`, `busybox-static`, `e2fsprogs`, `linux-image-cloud-amd64` and their dependencies. Use Debian's cloud-amd64 kernel. The script expects built-in ext4 and virtio PCI support, with virtio network and disk drivers available as modules.
- An official Node.js 24 LTS build with native ML-DSA-65 support. The lab used 24.22.3.

Run the following command in the directory containing `build-base.sh` and `archive.py`. Choose a new output directory outside your Git working tree. It must not exist yet.

```bash
bash build-base.sh "$HOME/qbit-vm-tools"
```

The script does not download software, change system settings or install a kernel. By default, it reads the Debian packages installed on the host and selects the latest cloud-amd64 kernel in `/boot`. You can also point it at a readable directory of unpacked Debian packages with `boot`, `etc` and `usr` subdirectories. Use only packages from trusted Debian repositories whose signatures you have verified.

Set `KVER` to select a specific kernel and matching modules. Set `NODE_BINARY` to the path of the Node executable.

```bash
DEBIAN_ROOT="$HOME/debian-packages" \
KVER=6.12.117+deb13-cloud-amd64 \
NODE_BINARY="$(command -v node)" \
bash build-base.sh "$HOME/qbit-vm-tools"
```

## Use the tools

Pass the generated directory to either test runner. It contains `qemu`, `mkfs`, `archive.py`, `base.cpio` and supporting files. The launchers refer to the Debian package directory from the build, so keep that directory available at runtime. Run `mkfs` only on new, dedicated virtual disk images. Keep the kernel, runtime, disks, test data and generated directory out of the source repository.

The base image contains only a minimal runtime. The runner packages the executable `/init` and the code under test separately. Inside the guest's `/init`, use `. /setup` to mount proc, sysfs and devtmpfs, load the virtio modules and bring up the network interface. Each guest configures its own address, mounts its own disk and runs its own node. Node.js is at `/bin/node`. Use this image only for isolated testing. Keep it off the public internet and never store real wallets on it.

The recorded runs used QEMU 10.0.13, Debian Linux 6.12.117+deb13-cloud-amd64, BusyBox 1.37.0 and e2fsprogs 1.47.2. Different kernel or runtime versions may change the image and boot time.

## Test recovery with three VMs

After preparing the base tools, run the following command from the project root. For three guests, allow 5 GiB of memory and 2 GiB of free disk space. The host also needs the OpenSSL CLI. The report path must not already exist.

```sh
python3 lab/mesh.py "$HOME/qbit-vm-tools" mesh.json
```

Each QEMU guest has its own network interface, MAC address and disk. Each boot uses a pair of anonymous UNIX sockets. Python forwards whole Ethernet frames between the connections. The network has no public ports or external routes. Each guest receives only its own private key and two pinned peer certificates. The runner sends commands over a serial console. The nodes exchange blocks and transactions over TLS 1.3.

1. Only A receives a ledger and a signed transaction file. B and C start with blank disks. B syncs from A. C pulls from both A and B and verifies the chain at height 2.
2. C shuts down cleanly. Once its process exits, A queues a 7 Q payment. B requests data from C and A in parallel. It must identify C as unavailable and fetch the pending signed transaction from A.
3. B mines block 3 from its local mempool. A requests data from C and B. It must receive exactly one block from B, none from C, and remove the confirmed payment from its mempool.
4. C reboots from the same disk. With its interface down, it recovers height 2. Once the interface comes up, C fetches block 3 from both A and B. It counts two received copies and appends only one block.
5. Each guest fetches and fully verifies both other ledgers. All six checks must yield the same tip hash. Every node must report balances of 43, 57 and 50 Q, an empty mempool and the same digest for the confirmed signed transaction.

This scenario makes one guest unreachable through a clean shutdown. C unmounts its disk normally. At each stage, the runner starts the nodes with their actual CLI arguments. The scenario does not cover sudden power loss, sustained load or failures across physical hosts. The report includes boot IDs, source validity, block counts, balances and digests of 15 files under test. The runner removes the virtual disks and certificates afterward.

## Run the two-VM tests

Return to the project root. Ensure that the host has the OpenSSL CLI and at least 1 GiB free in its temporary directory. Choose a new path for each report.

```sh
python3 lab/accept.py "$HOME/qbit-vm-tools" basic.json
python3 lab/accept.py "$HOME/qbit-vm-tools" retarget.json --retarget
python3 lab/accept.py "$HOME/qbit-vm-tools" relay.json --relay
```

Each command creates fresh temporary disks and TLS certificates. The two virtual network interfaces communicate only through a dedicated UNIX socket pair. They have no default route to an external network. The guests do not mount host directories. A starts with a ledger at height 2. B starts with an empty disk and uses `--delta` over mutual TLS to fetch the two blocks after genesis from A. Each test reboots B once, checks that its boot ID changed and ends with both guests reading and fully verifying each other's ledgers.

### Forks and reconnection

Both the default mode and `--retarget` generate conflicting signed payments for the two nodes. The runner disables B's network interface and confirms that A is unreachable. Each node queues its own payment, restarts and confirms that payment. After a full VM reboot, B recovers its original branch from its own disk before enabling its network interface. It then pulls A's branch with `--delta --pool`. Both nodes must end with the same tip hash, balances and cumulative work. The conflicting payment from the losing branch must stay out of the mempool.

The default mode compares branches with the same difficulty and should finish at height 4. In retarget mode, the VMs compute real proof of work using controlled timestamp intervals of 5 and 20 seconds to trigger difficulty changes. A reaches height 11 with 49,152 units of work. B reaches height 12 with 45,056 units of work. B must adopt A's branch. The three balances must be 43, 507 and 0 Q.

### Transaction relay and offline recovery

Choose either `--relay` or `--retarget`. They are mutually exclusive. Only A starts with a signed 7 Q payment. B receives no preloaded transaction file.

1. A imports the signed payment with `--pool --relay --tx`. B enables `--pool --relay` during its initial block pull and saves the pending transaction to disk.
2. B shuts down and reboots. While the network interface is down, the runner checks the mempool on disk, then starts the node separately to verify offline recovery of the transaction.
3. After enabling its network interface, B mines block 3 directly from its local mempool. A receives only that one new block through incremental sync. Both mempools must be empty and the balances must be 43, 57 and 50 Q.
4. The runner computes SHA-256 over the full transaction JSON, including the signature. It compares A's original file, both mempools, B's copies before and after the reboot, and the payment in block 3 on both nodes. The report records those content digests as `pendingSHA256` and `minedSHA256`, separately from the protocol transaction ID.

Any failed check produces a nonzero exit status. The reports include boot IDs, tip hashes, cumulative work, balances, counts of blocks received through incremental sync and digests of the code under test. Each run generates fresh addresses, signatures and hashes. After each test the VMs shut down and the runner removes temporary disks and certificates. Use these tools only in a dedicated local environment.

#!/usr/bin/env python3
"""Build one uncompressed Linux initramfs newc layer from a directory."""

import argparse
import os
from pathlib import Path
import stat


def archive(root, out, dev=False):
    inode = 0

    def pad(alignment=4):
        out.write(bytes(-out.tell() % alignment))

    def entry(name, mode, data=b'', major=0, minor=0):
        nonlocal inode
        inode += 1
        name = os.fsencode(name) + b'\0'
        file_obj = hasattr(data, 'read')
        size = os.fstat(data.fileno()).st_size if file_obj else len(data)
        fields = (inode, mode, 0, 0, 2 if stat.S_ISDIR(mode) else 1, 0,
                  size, 0, 0, major, minor, len(name), 0)
        if max(fields) > 0xffffffff:
            raise ValueError(f'newc field too large for {name!r}')
        out.write(b'070701' + b''.join(b'%08x' % f for f in fields))
        out.write(name)
        pad()
        if file_obj:
            left = size
            while left:
                chunk = data.read(min(left, 1024 * 1024))
                if not chunk:
                    raise EOFError('source file truncated during packing')
                out.write(chunk)
                left -= len(chunk)
        else:
            out.write(data)
        pad()

    def walk(folder):
        for path in sorted(folder.iterdir()):
            name = path.relative_to(root).as_posix()
            mode = path.lstat().st_mode
            if dev and name in ('dev/console', 'dev/null'):
                continue
            if dev and name == 'dev' and not stat.S_ISDIR(mode):
                raise ValueError('--dev requires dev to be a directory')
            if stat.S_ISDIR(mode):
                entry(name, mode)
                walk(path)
            elif stat.S_ISLNK(mode):
                entry(name, mode, os.fsencode(os.readlink(path)))
            elif stat.S_ISREG(mode):
                with path.open('rb') as file:
                    entry(name, mode, file)
            else:
                raise ValueError(f'Unsupported special file: {path}')

    walk(root)
    if dev:
        if not (root / 'dev').exists():
            entry('dev', stat.S_IFDIR | 0o755)
        entry('dev/console', stat.S_IFCHR | 0o600, major=5, minor=1)
        entry('dev/null', stat.S_IFCHR | 0o666, major=1, minor=3)
    entry('TRAILER!!!', 0)
    pad(512)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source_dir', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--dev', action='store_true', help='include early console and null devices')
    opts = parser.parse_args()
    if opts.source_dir.is_symlink() or not opts.source_dir.is_dir():
        parser.error('source_dir must be an actual directory')
    root = opts.source_dir.resolve()
    if opts.output.resolve().is_relative_to(root):
        parser.error('output must be outside source_dir')
    with opts.output.open('wb') as out:
        archive(root, out, opts.dev)

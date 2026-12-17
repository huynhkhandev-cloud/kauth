import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export function readProtectedBytes(path: string): Buffer {
  // Inspect the opened descriptor, not a path that can change between lstat and read.
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > 1_048_576 || (info.mode & 0o077) !== 0) throw new Error('A protected file must be regular, bounded, and owner-only (0600).');
    // One extra byte detects growth without reading an unbounded stream.
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== info.size) throw new Error('A protected file changed size while being read.');
    return bytes.subarray(0, length);
  } finally { closeSync(descriptor); }
}

export function readProtectedFile(path: string): string {
  return readProtectedBytes(path).toString('utf8');
}

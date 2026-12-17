import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Flush the complete private file before installing its directory entry. */
export function publishPrivateFile(path: string, contents: string | Buffer, install: (staging: string) => void): void {
  const parent = dirname(path);
  const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const staging = join(parent, `.ksso-key-${randomUUID()}.tmp`);
    const file = openSync(staging, 'wx', 0o600);
    try {
      try {
        writeFileSync(file, contents);
        fsyncSync(file);
      } finally { closeSync(file); }
      install(staging);
    } finally { rmSync(staging, { force: true }); }
    fsyncSync(directory);
  } finally { closeSync(directory); }
}

/** Publish a complete offline candidate without overwriting an existing destination. */
export function writeKeyCandidate(path: string, contents: string): void {
  publishPrivateFile(path, contents, (staging) => linkSync(staging, path));
}

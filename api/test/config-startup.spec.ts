import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { API_ROOT } from '../src/config/environment.js';

it('loads the API dotenv file from the project root and the API working directory', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'ksso-config-cwd-')));
  const api = join(project, 'api');
  try {
    await mkdir(api);
    await cp(join(API_ROOT, 'src'), join(api, 'src'), { recursive: true });
    for (const file of ['package.json', 'tsconfig.json']) await copyFile(join(API_ROOT, file), join(api, file));
    await symlink(join(API_ROOT, 'node_modules'), join(api, 'node_modules'), 'dir');
    await copyFile(join(API_ROOT, '.env.example'), join(api, '.env'));
    await writeFile(join(project, '.env'), 'KSSO_ISSUER=invalid-root-file\n');
    const read = promisify(execFile);
    for (const cwd of [project, api]) {
      const { stdout } = await read(process.execPath, [join(import.meta.dirname, 'support/read-config.mjs'), api], {
        cwd, env: { NODE_ENV: 'test', PORT: '5179', KSSO_PASSWORD_BLOCKLIST_FILE: 'lists/common.txt' }, timeout: 15000,
      });
      expect(JSON.parse(stdout)).toEqual({
        issuer: 'http://localhost:5173/oidc', port: 5179, blocklist: join(api, 'lists/common.txt'),
      });
    }
  } finally { await rm(project, { recursive: true, force: true }); }
}, 35000);

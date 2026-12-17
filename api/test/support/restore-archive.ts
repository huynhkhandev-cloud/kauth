import { execFile } from 'node:child_process';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ownerCollection } from './database-fixture.js';
import type { HttpFixture } from './http-fixture.js';

const execute = promisify(execFile);

/** Capture the stopped fixture's database. The ownership marker must survive the restore independently. */
export async function captureRestoreArchive(fixture: HttpFixture, directory: string) {
  const target = await fixture.ownedTarget();
  const config = join(directory, 'mongo-tools.yml');
  const archive = join(directory, 'database.archive.gz');
  // JSON is valid YAML. Passing a protected config file keeps URI credentials out of process arguments.
  await writeFile(config, JSON.stringify({ uri: target.uri }), { flag: 'wx', mode: 0o600 });
  await writeFile(archive, '', { flag: 'wx', mode: 0o600 });
  async function run(tool: 'mongodump' | 'mongorestore', options: string[]) {
    await fixture.ownedTarget();
    try {
      await execute(tool, ['--config', config, '--archive=' + archive, '--gzip', '--quiet', ...options], {
        timeout: 60000, killSignal: 'SIGKILL',
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`The restore drill requires ${tool} on PATH.`);
      throw new Error(`${tool} failed for the owned test database. Check tool version, test-role privileges and connectivity.`);
    }
  }

  await run('mongodump', ['--db', target.name, '--excludeCollection', ownerCollection]);
  if ((await stat(archive)).size === 0) throw new Error('The test database archive is empty.');
  return async () => {
    await run('mongorestore', ['--nsInclude', target.name + '.*', '--nsExclude', target.name + '.' + ownerCollection, '--drop', '--stopOnError']);
    await fixture.ownedTarget();
  };
}

import { KeyringOperationError, keyringCommand } from './keyring-command.js';

try {
  const result = keyringCommand(process.argv.slice(2));
  console.info(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  console.error(error instanceof KeyringOperationError ? error.message : 'Keyring preparation failed. Review file format, permissions, and output availability; key values are not logged.');
  process.exitCode = 1;
}

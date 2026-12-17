import { KeyOperationError, signingCommand } from './signing-command.js';

try {
  const result = signingCommand(process.argv.slice(2));
  console.info(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  console.error(error instanceof KeyOperationError ? error.message : 'Key file preparation failed. Review input format, permissions, and output availability; private material is not logged.');
  process.exitCode = 1;
}

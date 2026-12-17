import { describe, expect, it } from 'vitest';
import { testDatabaseTarget } from './support/database-target.js';

const valid = {
  NODE_ENV: 'test',
  KSSO_TEST_MONGODB_URI: 'mongodb://127.0.0.1:27017/ksso_test_transactions?replicaSet=rs0',
  KSSO_TEST_MONGODB_NAME: 'ksso_test_transactions',
  KSSO_TEST_CONFIRM_DATABASE: 'ksso_test_transactions',
};

describe('isolated database target guard', () => {
  it('accepts an explicitly confirmed test database', () => {
    expect(testDatabaseTarget(valid)).toEqual({ uri: valid.KSSO_TEST_MONGODB_URI, name: valid.KSSO_TEST_MONGODB_NAME });
  });

  it.each([
    'mongodb://first:27017,second:27017/ksso_test_transactions?replicaSet=rs0',
    'mongodb+srv://synthetic-user:synthetic-password@cluster.example.test/ksso_test_transactions?authSource=admin',
  ])('accepts explicit replica-set/SRV topology without changing the target', (uri) => {
    expect(testDatabaseTarget({ ...valid, KSSO_TEST_MONGODB_URI: uri }).name).toBe(valid.KSSO_TEST_MONGODB_NAME);
  });

  it('never falls back to application database variables', () => {
    expect(() => testDatabaseTarget({ NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1/sso', MONGODB_NAME: 'sso' })).toThrow('Set KSSO_TEST_MONGODB_URI');
  });

  const invalid: Array<[string, Record<string, string | undefined>]> = [
    ['production process', { NODE_ENV: 'production' }],
    ['missing confirmation', { KSSO_TEST_CONFIRM_DATABASE: undefined }],
    ['different confirmation', { KSSO_TEST_CONFIRM_DATABASE: 'ksso_test_other' }],
    ['ordinary database name', { KSSO_TEST_MONGODB_NAME: 'sso', KSSO_TEST_CONFIRM_DATABASE: 'sso' }],
    ['uppercase test name', { KSSO_TEST_MONGODB_NAME: 'KSSO_TEST_DATA' }],
    ['missing URI', { KSSO_TEST_MONGODB_URI: undefined }],
    ['copied application URI', { KSSO_TEST_MONGODB_URI: 'mongodb://127.0.0.1/sso' }],
    ['missing URI database', { KSSO_TEST_MONGODB_URI: 'mongodb://127.0.0.1/?replicaSet=rs0' }],
    ['encoded URI database', { KSSO_TEST_MONGODB_URI: 'mongodb://127.0.0.1/%6bsso_test_transactions' }],
    ['URI fragment', { KSSO_TEST_MONGODB_URI: `${valid.KSSO_TEST_MONGODB_URI}#extra` }],
    ['URI whitespace', { KSSO_TEST_MONGODB_URI: `${valid.KSSO_TEST_MONGODB_URI}\n` }],
    ['unsupported scheme', { KSSO_TEST_MONGODB_URI: 'https://example.test/ksso_test_transactions' }],
  ];
  it.each(invalid)('rejects %s before connection setup', (_description, changes) => {
    expect(() => testDatabaseTarget({ ...valid, ...changes })).toThrow();
  });

  it('does not include URI credentials in a validation error', () => {
    const uri = 'mongodb://sensitive-user:sensitive-password@host.example.test/sso';
    let message = '';
    try { testDatabaseTarget({ ...valid, KSSO_TEST_MONGODB_URI: uri }); }
    catch (error) { message = (error as Error).message; }
    expect(message).toContain('same isolated database');
    expect(message).not.toMatch(/sensitive-user|sensitive-password|host\.example/);
  });
});

export interface TestDatabaseTarget { uri: string; name: string }

/** No dotenv or application configuration fallback is permitted here. */
export function testDatabaseTarget(env: Readonly<Record<string, string | undefined>>): TestDatabaseTarget {
  if (env.NODE_ENV !== 'test') throw new Error('Database fixtures require NODE_ENV=test.');
  const uri = env.KSSO_TEST_MONGODB_URI;
  const name = env.KSSO_TEST_MONGODB_NAME;
  if (!uri || !name) throw new Error('Set KSSO_TEST_MONGODB_URI and KSSO_TEST_MONGODB_NAME explicitly.');
  if (!/^ksso_test_[a-z0-9][a-z0-9_]{0,39}$/.test(name)) throw new Error('The isolated database name must start with ksso_test_ and contain only lowercase letters, digits and underscores.');
  if (env.KSSO_TEST_CONFIRM_DATABASE !== name) throw new Error('KSSO_TEST_CONFIRM_DATABASE must exactly match the isolated database name.');
  // Require a literal database component; do not reinterpret encoded names or
  // silently override a production database named in a copied URI.
  const match = /^mongodb(?:\+srv)?:\/\/[^/?#\s]+\/([^/?#\s]+)(?:\?[^#\s]*)?$/.exec(uri);
  if (/\s/.test(uri) || !match || match[1] !== name) throw new Error('The test MongoDB URI must explicitly name the same isolated database.');
  return { uri, name };
}

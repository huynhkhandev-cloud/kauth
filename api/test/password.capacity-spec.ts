import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { createHttpFixture, type HttpActor, type HttpFixture } from './support/http-fixture.js';
import {
  authorization, beginInteraction, createPasswordIdentity, createProtocolClient,
  ProtocolBrowser, submitPassword, type PasswordIdentity, type ProtocolClient,
} from './support/oidc-flow.js';
import { withKeyReplica } from './support/replica-cluster.js';

const lanes = 8;
const requestsPerLane = 8;

function target(name: string, unitInterval = false): number {
  const raw = process.env[name]?.trim();
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || (unitInterval ? value < 0 || value >= 1 : value <= 0)) {
    throw new Error(`Set ${name} to a ${unitInterval ? 'fraction from 0 up to (excluding) 1' : 'positive number'} before measuring capacity.`);
  }
  return value;
}

async function interaction(api: HttpFixture, client: ProtocolClient) {
  const browser = new ProtocolBrowser(api);
  const { uid, stage } = await beginInteraction(browser, authorization(api, client));
  expect(stage).toBe('password');
  return { browser, uid };
}

async function snapshot(api: HttpFixture, reader: HttpActor) {
  const { text } = await api.request('get', '/api/v1/internal/metrics', reader).expect(200);
  const lines = text.split('\n');
  function value(metric: string) {
    const sample = lines.find((line) => line.startsWith(metric + ' '));
    const number = sample && Number(sample.slice(metric.length + 1));
    if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error(`Missing capacity sample ${metric}.`);
    return number;
  }
  return {
    operations: value('ksso_password_hash_operations_total'),
    executionSeconds: value('ksso_password_hash_execution_seconds_total'),
    nativeFailures: value('ksso_password_hash_failures_total'),
    queueFull: value('ksso_password_hash_rejections_total{reason="queue_full"}'),
    queueTimeouts: value('ksso_password_hash_rejections_total{reason="queue_timeout"}'),
    rssBytes: value('ksso_process_resident_memory_bytes'),
    peakRssBytes: value('ksso_process_peak_resident_memory_bytes'),
  };
}

async function checkSharedLimit(fixture: HttpFixture, replicas: HttpFixture[], client: ProtocolClient) {
  // A fresh pair on retry isolates a real fixed-window rollover.
  for (let trial = 0; trial < 2; trial++) {
    const identity = await createPasswordIdentity(fixture);
    const wrong = { ...identity, password: identity.password + 'x' };
    const attempts = await Promise.all(replicas.map((api) => interaction(api, client)));
    const send = (index: number, candidate: PasswordIdentity) => {
      const { browser, uid } = attempts[index];
      return submitPassword(browser, uid, candidate);
    };
    const window = async () => Math.floor((await fixture.database.primaryTime()).getTime() / 900000);
    const initial = await window();
    for (let i = 0; i < 4; i++) await send(i % 2, wrong).expect(401);
    const last = await Promise.all([send(0, wrong), send(1, wrong)]);
    const denied = await Promise.all([send(0, identity), send(1, identity)]);
    if (await window() !== initial) continue;
    expect(last.map((reply) => reply.status).sort((a, b) => a - b)).toEqual([401, 429]);
    for (const reply of denied) {
      expect(reply.status).toBe(429);
      expect(reply.body.error.code).toBe('rate_limited');
      expect(Number(reply.headers['retry-after'])).toBeGreaterThan(0);
    }
    return;
  }
  throw new Error('The shared-limit sample crossed two MongoDB windows.');
}

it('measures password verification across two API processes against recorded targets', async () => {
  const targets = {
    p95Ms: target('KSSO_TEST_CAPACITY_MAX_P95_MS'),
    errorFraction: target('KSSO_TEST_CAPACITY_MAX_ERROR_FRACTION', true),
    successesPerSecond: target('KSSO_TEST_CAPACITY_MIN_SUCCESS_RPS'),
    peakMiBPerProcess: target('KSSO_TEST_CAPACITY_MAX_PEAK_MIB'),
  };
  const fixture = await createHttpFixture();
  try {
    const reader = await fixture.createActor({ roles: ['security_admin'] });
    const client = await createProtocolClient(fixture);
    await withKeyReplica(fixture, {}, (left) => withKeyReplica(fixture, {}, async (right) => {
      const replicas = [left, right];
      await checkSharedLimit(fixture, replicas, client);
      const workload = [];
      for (let index = 0; index < lanes; index++) {
        const identity = await createPasswordIdentity(fixture);
        const api = replicas[index % replicas.length];
        const attempts = [];
        for (let n = 0; n < requestsPerLane; n++) attempts.push(await interaction(api, client));
        workload.push({ identity, attempts });
      }
      const before = await Promise.all(replicas.map((api) => snapshot(api, reader)));
      const started = performance.now();
      const results = await Promise.all(workload.map(async ({ identity, attempts }) => {
        const samples = [];
        for (const { browser, uid } of attempts) {
          const sent = performance.now();
          let success = false;
          try {
            const response = await submitPassword(browser, uid, identity);
            success = response.status === 200 && response.body.stage === 'consent';
          } catch {
            // Transport failures and client timeouts count against the same request budget.
          }
          samples.push({ success, ms: performance.now() - sent });
        }
        return samples;
      }));
      const seconds = (performance.now() - started) / 1000;
      const samples = results.flat();
      const success = samples.filter((sample) => sample.success).length;
      const latencies = samples.map((sample) => sample.ms).sort((a, b) => a - b);
      const p95Ms = latencies[Math.ceil(0.95 * samples.length) - 1];
      const errorFraction = (samples.length - success) / samples.length;
      const successesPerSecond = success / seconds;
      const after = await Promise.all(replicas.map((api) => snapshot(api, reader)));
      const processes = after.map((end, index) => ({
        operations: end.operations - before[index].operations,
        nativeFailures: end.nativeFailures - before[index].nativeFailures,
        executionSeconds: end.executionSeconds - before[index].executionSeconds,
        queueFull: end.queueFull - before[index].queueFull,
        queueTimeouts: end.queueTimeouts - before[index].queueTimeouts,
        rssBeforeBytes: before[index].rssBytes, rssAfterBytes: end.rssBytes, peakMiB: end.peakRssBytes / 2 ** 20,
      }));
      console.info(JSON.stringify({
        acceptance: 'OPS-05', node: process.version, lanes, requests: samples.length, success, seconds,
        hashConcurrency: fixture.settings.get('KSSO_HASH_CONCURRENCY'), targets, p95Ms, errorFraction, successesPerSecond, processes,
      }));
      for (const [index, replica] of processes.entries()) {
        const served = results.filter((_, lane) => lane % replicas.length === index).flat();
        expect(served.some((sample) => sample.success)).toBe(true);
        expect(replica.operations).toBeGreaterThanOrEqual(served.filter((sample) => sample.success).length);
        expect(replica.peakMiB).toBeLessThanOrEqual(targets.peakMiBPerProcess);
      }
      expect(p95Ms).toBeLessThanOrEqual(targets.p95Ms);
      expect(errorFraction).toBeLessThanOrEqual(targets.errorFraction);
      expect(successesPerSecond).toBeGreaterThanOrEqual(targets.successesPerSecond);
    }));
  } finally { await fixture.close(); }
});

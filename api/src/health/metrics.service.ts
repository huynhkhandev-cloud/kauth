import { Injectable } from '@nestjs/common';
import type { PasswordService } from '../credentials/password.service.js';
import type { HealthService } from './health.service.js';

@Injectable()
export class MetricsService {
  private readonly requests = new Map<string, number>();
  private readonly securityEvents = new Map<string, number>();
  private readonly buckets = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];
  private readonly observations = this.buckets.map(() => 0);
  private count = 0;
  private duration = 0;
  private refreshReuseRevocations = 0;
  private authorizationRequests = 0;
  private authorizationCompletions = 0;
  private readonly tokenResponses = { success: 0, failure: 0 };

  startAuthorization(): void { this.authorizationRequests++; }
  completeAuthorization(): void { this.authorizationCompletions++; }
  tokenResponse(status: number): void {
    this.tokenResponses[status >= 200 && status < 300 ? 'success' : 'failure']++;
  }

  request(area: 'oidc' | 'interaction' | 'api' | 'static', status: number, seconds: number): void {
    const label = `area="${area}",status="${Math.floor(status / 100)}xx"`;
    this.requests.set(label, (this.requests.get(label) ?? 0) + 1);
    this.count++; this.duration += seconds;
    for (let index = 0; index < this.buckets.length; index++) if (seconds <= this.buckets[index]) this.observations[index]++;
  }
  security(action: string, outcome: 'success' | 'failure', reason?: unknown): void {
    if (action === 'oidc.grant_revoked' && outcome === 'success' && reason === 'refresh_reuse') this.refreshReuseRevocations++;
    if (!/^[a-z_.]{1,80}$/.test(action)) return;
    const label = `action="${action}",outcome="${outcome}"`;
    if (!this.securityEvents.has(label) && this.securityEvents.size >= 128) return;
    this.securityEvents.set(label, (this.securityEvents.get(label) ?? 0) + 1);
  }
  render(hashes: ReturnType<PasswordService['capacity']>, operations: Awaited<ReturnType<HealthService['measurements']>>): string {
    const lines = ['# TYPE ksso_http_requests_total counter', ...[...this.requests].map(([labels, value]) => `ksso_http_requests_total{${labels}} ${value}`), '# TYPE ksso_http_duration_seconds histogram'];
    for (let index = 0; index < this.buckets.length; index++) lines.push(`ksso_http_duration_seconds_bucket{le="${this.buckets[index]}"} ${this.observations[index]}`);
    lines.push(`ksso_http_duration_seconds_bucket{le="+Inf"} ${this.count}`, `ksso_http_duration_seconds_sum ${this.duration}`, `ksso_http_duration_seconds_count ${this.count}`, '# TYPE ksso_security_events_total counter');
    for (const [labels, value] of this.securityEvents) lines.push(`ksso_security_events_total{${labels}} ${value}`);

    const sample = (name: string, type: 'gauge' | 'counter', value: number | undefined) => {
      if (value !== undefined && Number.isFinite(value)) lines.push(`# TYPE ${name} ${type}`, `${name} ${value}`);
    };
    sample('ksso_refresh_reuse_revocations_total', 'counter', this.refreshReuseRevocations);
    sample('ksso_oidc_authorization_requests_total', 'counter', this.authorizationRequests);
    sample('ksso_oidc_authorization_completions_total', 'counter', this.authorizationCompletions);
    lines.push('# TYPE ksso_oidc_token_responses_total counter',
      `ksso_oidc_token_responses_total{outcome="success"} ${this.tokenResponses.success}`,
      `ksso_oidc_token_responses_total{outcome="failure"} ${this.tokenResponses.failure}`);
    sample('ksso_process_resident_memory_bytes', 'gauge', process.memoryUsage.rss());
    sample('ksso_process_peak_resident_memory_bytes', 'gauge', process.resourceUsage().maxRSS * 1024);
    sample('ksso_password_hash_operations_total', 'counter', hashes.completed);
    sample('ksso_password_hash_failures_total', 'counter', hashes.nativeFailures);
    sample('ksso_password_hash_execution_seconds_total', 'counter', hashes.executionSeconds);
    sample('ksso_password_hash_active', 'gauge', hashes.active);
    sample('ksso_password_hash_concurrency_limit', 'gauge', hashes.concurrency);
    sample('ksso_password_hash_queued', 'gauge', hashes.queued);
    sample('ksso_password_hash_queue_limit', 'gauge', hashes.queueLimit);
    lines.push('# TYPE ksso_password_hash_rejections_total counter',
      `ksso_password_hash_rejections_total{reason="queue_full"} ${hashes.queueFull}`,
      `ksso_password_hash_rejections_total{reason="queue_timeout"} ${hashes.queueTimeout}`);

    const { pool, primary, queues, signing } = operations;
    sample('ksso_signing_keys_published', 'gauge', signing.published);
    sample('ksso_signing_key_activated_timestamp_seconds', 'gauge', signing.activatedAtSeconds);
    sample('ksso_signing_key_earliest_retire_after_timestamp_seconds', 'gauge', signing.earliestRetireAfterSeconds);
    lines.push('# TYPE ksso_mongodb_pool_checkouts_total counter',
      `ksso_mongodb_pool_checkouts_total{outcome="acquired"} ${pool.acquired}`,
      `ksso_mongodb_pool_checkouts_total{outcome="failed"} ${pool.failed}`);
    sample('ksso_mongodb_pool_checkout_timeouts_total', 'counter', pool.timeouts);
    sample('ksso_mongodb_pool_checkout_wait_seconds_total', 'counter', pool.waitSeconds);
    sample('ksso_mongodb_primary_probe_success', 'gauge', Number(primary !== undefined));
    sample('ksso_mongodb_primary_round_trip_seconds', 'gauge', primary?.roundTripSeconds);
    sample('ksso_mongodb_primary_clock_offset_seconds', 'gauge', primary?.clockOffsetSeconds);
    sample('ksso_mongodb_majority_commit_gap_seconds', 'gauge', primary?.majorityCommitGapSeconds);

    sample('ksso_queue_probe_success', 'gauge', Number(queues.mail !== undefined && queues.grantRevocationAudit !== undefined));
    sample('ksso_mail_jobs_pending', 'gauge', queues.mail?.pending);
    sample('ksso_mail_jobs_awaiting_retry', 'gauge', queues.mail?.awaitingRetry);
    sample('ksso_mail_jobs_expired_leases', 'gauge', queues.mail?.expiredLeases);
    sample('ksso_mail_jobs_dead', 'gauge', queues.mail?.dead);
    sample('ksso_mail_oldest_pending_age_seconds', 'gauge', queues.mail?.oldestAgeSeconds);
    sample('ksso_grant_audits_pending', 'gauge', queues.grantRevocationAudit?.pending);
    sample('ksso_grant_audit_oldest_pending_age_seconds', 'gauge', queues.grantRevocationAudit?.oldestAgeSeconds);
    return `${lines.join('\n')}\n`;
  }
}

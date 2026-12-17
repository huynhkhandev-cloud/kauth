# Dedicated mail worker

The API commits encrypted outbox jobs alongside account mutations. `api/src/mail/worker.main.ts` starts a separate Nest application context for delivery and password-reset request processing. It opens no HTTP listener and does not instantiate the OIDC provider or API controllers. `npm run worker:mail` points to `dist/mail/worker.main.js`; use artifacts matching the current source.

These are instructions for an authorized operator. The implementation agent has not built, started, or tested the worker, connected to the database, or sent mail. The existing local configuration has not been enabled for delivery by these edits.

## Startup

Review the target database, SMTP account, sender, public origin, and queued messages. The worker loads the same validated environment and protected key files as the API; all required fields still apply. Use a MongoDB replica set with migrations 0001–0005 applied and matching keys to decrypt existing jobs. Keep restored and isolated databases disconnected from real delivery.

From `api/`, after that review:

```sh
KSSO_MAIL_WORKER=true npm run worker:mail
```

The explicit flag is required by the dedicated process. The API process only queues messages regardless of this flag. The worker checks migration records/indexes and the restore maintenance gate before scheduling work. Its readiness log means initialization completed, not that SMTP delivery has succeeded. Startup errors report bounded diagnostics without printing configuration values or raw SMTP errors.

Startup reserves its lifecycle state before the asynchronous database checks. A concurrent second `start()` is rejected instead of creating another polling chain. A failed startup gate releases that reservation for a later retry; shutdown remains terminal for that worker instance. This behavior is implemented in source and covered by unexecuted acceptance cases.

If the mailer rejects the configured sender during startup, the worker identifies `KSSO_MAIL_FROM` in its diagnostic. Set it to a single address, optionally with a display name such as `K-SSO <no-reply@example.test>`. The diagnostic omits the supplied value.

For authenticated delivery to a remote SMTP host, set `KSSO_SMTP_TLS_MODE` to `starttls_required` or `implicit_tls`. The worker rejects this configuration with TLS disabled before claiming any jobs. Development mail sinks on loopback can use plaintext authentication. Production requires verified TLS for every relay.

Set `KSSO_SMTP_HOST` to the relay hostname or IP address, for example `smtp.gmail.com`, and use `KSSO_SMTP_PORT` for the port. The configuration reader accepts bare and bracketed IPv6 addresses and passes a bare address to the socket. A pasted SMTP URL, embedded port or whitespace produces a startup diagnostic naming only the setting.

For Gmail, set `KSSO_SMTP_USERNAME` to the sending account and `KSSO_SMTP_PASSWORD` to its App Password. Set `KSSO_MAIL_FROM` to the sender address or alias. Before claiming mail, the worker checks for the template address, whitespace in the Gmail username and a blank App Password. Diagnostics identify the affected setting. The worker passes the configured credential text to the relay for authentication.

## Processing and retry behavior

- One worker processes at most one job at a time; independent worker processes coordinate with MongoDB leases. Each lease lasts two minutes and carries the worker ID and attempt number. A stale attempt cannot acknowledge or reschedule a newer lease.
- MongoDB timestamps queue admission, lease expiry and retry deadlines. Workers compare these timestamps against the database clock when polling, before SMTP, and when recording an outcome. Before delivery the worker subtracts elapsed local monotonic time from the remaining lease and retention budget. A host clock adjustment cannot make a future retry or another worker's live lease due. The protected queue gauges also use database time for retention and age.
- The worker polls one second after the previous poll finishes. It checks restore maintenance before claiming work and again after a claim, inside the transaction for reset requests. If it observes a restore gate after claiming work, it leaves the claim to expire. Stop and drain workers before restoring a snapshot because a send or transaction may already be in progress.
- Immediately before SMTP, the worker reads the current job owner, attempt, lease deadline and retention deadline. A replaced or expired claim skips delivery. The send requests cancellation at the earliest of the lease deadline, retention deadline and 30 seconds. The durable queue schedules retries.
- A malformed message, a permanent recipient or message rejection, or a permanent `MAIL FROM` size rejection with enhanced code `5.3.4` moves the job to `dead` on that attempt. A 4xx reply, connection loss during submission, sender authentication failure or TLS negotiation failure schedules a retry. This includes a `530` authentication requirement returned at `RCPT TO` or `DATA`. Correct the worker's relay credentials or TLS settings before the queue exhausts its eight attempts. Retry delays increase exponentially up to one hour. Cleanup inspects up to 100 exhausted jobs per tick. [SMTP reply codes](https://www.rfc-editor.org/rfc/rfc5321#section-4.2.1) and [SMTP authentication replies](https://www.rfc-editor.org/rfc/rfc4954#section-6)
- After decryption, both delivery and password-reset processing require one email address and string subject and text fields. A malformed payload ends the attempt before SMTP or reset-token issuance. If the worker cannot decrypt the envelope, it retries within the same eight-attempt limit so a restored key can make the job readable again.
- After a failed attempt updates the queue, the worker logs the outcome and a bounded diagnostic. For example, `Mail job scheduled for retry (SMTP AUTH 535).` points to the worker's relay credentials. `Mail job marked dead (SMTP RCPT TO 550 5.1.1).` identifies a permanent recipient rejection. The diagnostic uses the SMTP command and numeric reply codes. `SMTP timeout` covers both an individual SMTP phase and the deadline for the whole send. If the lease changed or expired before the update, the warning reports that the worker lost the claim.
- Password-reset processing frees the source job's queue slot inside a transaction before enqueuing its replacement. The worker takes the lease and retention deadlines from the job it acknowledges. After the writes and before commit, it checks both deadlines against the MongoDB primary's clock. If either has elapsed, MongoDB rolls back the token replacement, email, audit event and acknowledgement together. A previously valid reset link keeps its original expiry. Concurrent requests serialize on the account.
- If the sender loses the final SMTP reply, the receiver may already have stored the message. If SMTP confirms acceptance but MongoDB acknowledgement fails, the worker leaves the claim intact. A committed acknowledgement ends delivery. With an uncommitted acknowledgement, the next worker may deliver again after lease expiry. Each attempt uses the job's event ID to derive the same Message-ID for the same sender. A mailbox may receive duplicates with that ID. Copies of an action email carry the same expiring, single-use token.

Security notifications for enrollment, factor changes, recovery-code use, and credential/account operations share this queue. Admission defaults to 10,000 live pending or processing jobs. Writers in every API replica update the same MongoDB guard before counting jobs up to that limit. If two transactions try to create the first guard, the losing transaction retries its account writes and the capacity check together. At capacity, operations requiring a notification roll back and return a temporary failure. SMTP delivery starts after commit.

For public password resets, the API commits the per-address quota and the queued request in one transaction. A full queue returns HTTP 503 to an otherwise eligible request and leaves its address quota available for a retry. The per-IP limit counts every attempt, including those made during an outage. Once the address quota is exhausted, the API returns the usual HTTP 202 response and skips queue admission.

Gmail can return `550 5.4.5` when a sender reaches the daily sending limit. The worker retries this reply under the existing eight-attempt limit, including when Gmail returns it for a recipient or after the message body. Google can restrict sending for up to 24 hours, which can outlast the retry window or a reset link. Once the relay accepts mail again, a user can request a fresh password reset. [Google SMTP errors](https://support.google.com/a/answer/3726730?hl=en) and [Google Workspace sending limits](https://support.google.com/a/answer/166852?hl=en).

For `550 5.7.26`, check the sending domain's SPF, DKIM and DMARC configuration while the message is pending. When the configured relay is `smtp.gmail.com` or `smtp-relay.gmail.com`, the worker also retries Google's `550 5.7.27` (SPF) and `550 5.7.30` (DKIM). The queue retries the original email within its eight-attempt budget. A password-reset link keeps its original expiry. [Google SMTP errors](https://support.google.com/a/answer/3726730?hl=en)

If two workers process requests for the same account, each committed issuance replaces the previous link. Only the link from the last committed issuance can reset the password. SMTP can deliver the messages in a different order. The worker acknowledges requests for ineligible accounts without issuing a token or queuing a reset email.

## Shutdown and observation

Send SIGTERM or SIGINT through the process supervisor. During startup, the worker cancels its migration or restore-state read and waits for it to settle before Nest closes MongoDB. The readiness log is emitted only after both checks succeed and polling is scheduled.

During polling, shutdown cancels the maintenance read or the search for exhausted jobs and waits for the read to settle. If the worker already submitted a cleanup write, it waits for MongoDB to finish before stopping. A claim already submitted to MongoDB can succeed during shutdown. The worker finishes that job and records its outcome before Nest closes SMTP and MongoDB. Give the process enough time for the current SMTP and database operations to finish. Forced termination can leave a lease to expire and lead to duplicate delivery.

The worker has no HTTP health endpoint. Supervise its process and inspect queue progress through the API's protected `/api/v1/internal/health` endpoint: pending/processing count, dead count, and oldest queue age. API readiness alone does not prove that a worker is alive or mail is delivered. Review sustained queue age, dead jobs, worker exit, and redacted processing-failure logs. There is no automatic dead-letter replay command; investigate delivery state and action-token expiry before any controlled retry.

The internal health response includes two counts within `mail.pending`. Both use retained jobs and the MongoDB clock.

| Internal health | Prometheus | Jobs counted |
| --- | --- | --- |
| `mail.awaitingRetry` | `ksso_mail_jobs_awaiting_retry` | Pending jobs that have already had an attempt. |
| `mail.expiredLeases` | `ksso_mail_jobs_expired_leases` | Processing jobs whose lease has expired. The next worker can claim them again, or mark them dead if they used the final attempt. |

If expired leases persist across polls and queue age keeps rising, check the worker supervisor and processing logs. An expired lease can follow SMTP acceptance if the worker lost the acknowledgement.

## Evidence still required

`api/test/mail-worker.integration-spec.ts` covers startup, retry, lease replacement, expiry after claim, maintenance before dispatch, shutdown, reset rollback and queue capacity. It includes a producer ten minutes ahead of MongoDB, a worker ten minutes behind, and a fast worker polling a live claim. Its non-network transport separates SMTP acceptance from a database acknowledgement that throws before or after commit. A first-insert collision on the admission record exercises retry of the account mutation and enqueue in the same transaction.

`api/test/mail-delivery.e2e-spec.ts` uses an isolated MongoDB replica set, independent worker processes and a loopback SMTP receiver. It covers public reset requests across a temporary rejection and restart, two workers with concurrent sends, loss of the sender after DATA on an ordinary or final attempt, SIGTERM during delivery, greeting timeout, required STARTTLS against a plaintext receiver, and permanent recipient rejection. The reset case waits through the first retry interval. Once the receiver has a copy, it withholds the final reply and the sender is stopped. The next worker waits for the original two-minute lease to expire. The case uses the MongoDB lease timestamps to check when each worker claimed the email. It checks the Message-ID and token in both copies and submits both links through the public API. The separate notification crash cases advance lease deadlines in the fixture.

Both suites await execution. Production acceptance also requires delivery with a verified certificate and the configured SMTP account, mailbox receipt, natural lease expiry, deployment shutdown timing, and a restore rehearsal.

The loopback suite covers an advertised `SIZE` smaller than the message, a `552 5.3.4` reply to `MAIL FROM`, and a sender policy rejection followed by a successful retry. It checks how far the SMTP conversation proceeded and the resulting queue status.

The SMTP suite includes a delayed delivery across worker replacement. The first reset message receives a temporary recipient rejection. A second worker processes a fresh request for the same address and delivers its link before retrying the old message. The case submits both links through the public API and expects one password change.

The final-reply cases submit a public password reset. The loopback receiver returns 451, 554, `550 5.4.5` or `550 5.7.26`, or accepts the message and drops the connection before replying. The 554 case checks the terminal queue record. The other cases let the same worker reach its scheduled retry and check that the delivered link resets the password exactly once. These cases await execution.

The SMTP suite also has eight cases for authenticated submission. Each of STARTTLS and implicit TLS uses a disposable certificate and credentials. A valid connection must deliver one notification. An untrusted certificate, a hostname mismatch or an incorrect password must leave the job pending for retry. The receiver counts authentication and SMTP envelopes so the cases can check where delivery stopped. These cases require OpenSSL on PATH and await execution.

Two further cases have the TLS relay require authentication at `RCPT TO` or `DATA`. The first worker connects without credentials. After it records the retry, a replacement worker authenticates and delivers the queued notification. Both cases await execution.

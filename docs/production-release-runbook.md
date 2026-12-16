# PaceFlow Production Release Runbook

This runbook is a release checklist, not authorization to deploy. Production deployment,
configuration changes, database migrations, and billing changes require separate approval.

## 1. Validate the candidate

- Confirm the intended commit is on `main`.
- Require the Application CI workflow to pass:
  - frozen Bun lockfile installation
  - TypeScript validation (`bun run lint`)
  - production frontend build (`bun run build`)
  - distribution unit tests
  - server unit and integration tests
- For scheduler changes, also require the distribution benchmark workflow and its correctness gates.
- Review the exact diff and confirm no secrets, credentials, or environment files were committed.

### Recent scheduler release evidence

As of 2026-12-16, PR #74 through PR #76 are merged on `main`.

- PR #74 (`1b35066a720f0d699ceb3c9d0ae54b499fef6d93`) keeps cancelled and
  missing task prerequisites blocking their dependent tasks. Its post-merge
  Application CI run #107 and Distribution Engine Benchmark run #88 passed.
- PR #75 (`3a95a2adc22621e3e9c602778b5afd8fdbb1883c`) refreshes release
  documentation through PR #74. Its post-merge Application CI run #109 passed.
- PR #76 (`ebc1123da76ec12458067948ea7a5264185a0abc`) corrects the default
  task-level `weekdays` recurrence to Monday-Friday using Sunday=0 weekday
  numbering, with an end-to-end regression test. Its PR Application CI and
  Distribution Engine Benchmark passed; post-merge Application CI run
  #110 and Distribution Engine Benchmark run #90 also passed.

These checks confirm automated code validation only. They do not replace staging
verification, hosting/persistence checks, billing review, or the separate approval
required for deployment and production changes.

## 2. Confirm the hosting configuration

The repository's example environment describes an AI Studio / Cloud Run style deployment,
but that does not establish which platform or settings the live service currently uses.
Before release, identify the actual hosting service, region, billing account, revision,
service account, instance limits, and configured persistent volumes.

The server listens on `PORT` (falling back to `DEFAULT_APP_PORT` or 3000), binds to
`0.0.0.0`, and serves the Vite `dist` build when `NODE_ENV=production`.
The application health endpoint is `GET /api/health`.

## 3. Verify distribution persistence before enabling Apply/Rollback

Use an authenticated, read-only request to `GET /api/distribution/jobs` and inspect only
the returned `storePersistence` object. Do not share the full response, bearer token,
cookies, user identifiers, or credentials in issue comments or chat.

For a horizontally scaled service, require Firestore-backed durable job storage and
distributed Firestore locking. Expected diagnostic characteristics include:

- `durableMode: true`
- `storageScope: "firestore_admin"`
- `isEphemeralStorage: false`
- `multiInstanceShared: true`
- `concurrencyLockScope: "distributed_firestore"`
- `singleInstanceRequired: false`

If using the local durable-store fallback, it is single-instance only. Confirm
`PACEFLOW_MAX_INSTANCES=1` (and `PACEFLOW_MULTI_INSTANCE=false`) and mount persistent
storage at the configured `PACEFLOW_DISTRIBUTION_JOBS_DIR`. Do not assume a container's
temporary filesystem survives replacement or rescheduling. Multi-instance mode without
shared Firestore persistence and locking must remain blocked.

The documented Firestore Admin ADC option is `PACEFLOW_FIRESTORE_ADMIN_ADC=true`.
For Cloud Run, grant the runtime service account only the required Firestore IAM access
(for example, the documented `roles/datastore.user` role). Alternatively, configure a
service account secret using the platform's secret manager. Never put service-account
JSON in source control or client-side variables.

## 4. Verify required secrets and integrations

Check presence and validity through the hosting platform's secret/configuration interface.
Never paste secret values into logs, pull requests, or support messages.

- `GEMINI_API_KEY` for Gemini AI calls.
- `NOTION_TOKEN_ENCRYPTION_KEY` (or supported alias) in production when Notion token
  encryption is used. Preserve the same key across revisions; rotating it without a
  migration plan can make stored credentials undecryptable.
- Firebase project configuration file and runtime Firebase Admin identity.
- `NOTIFICATION_ACTION_SECRET` when signed notification action links are used. Configure a
  stable server-side value (for example, 32 random bytes encoded as hex) and preserve it
  across restarts and every application instance. The code's random in-memory fallback is
  process-local, so previously delivered push action tokens become invalid after a restart
  when this setting is absent. Store the value in the hosting platform's secret manager;
  never commit or expose it.
- Optional integrations only when enabled, such as WhatsApp, VAPID, and Google OAuth.

## 5. Verify billing and free-tier assumptions

Do not promise a zero-cost deployment based only on repository configuration. Verify the
actual hosting product, region, billing mode, minimum instances, network egress, build
usage, Firestore database metadata, and current billing reports.

For Firestore, inspect the database resource's actual `freeTier` metadata where available.
Do not infer eligibility solely from whether the database ID is `(default)` or a named ID.
Do not change, delete, or migrate a database merely to test eligibility.

## 6. Staging smoke test

After a separately approved staging deployment:

1. Confirm `GET /api/health` returns HTTP 200 and `status: "ok"`.
2. Sign in with a test account and verify authenticated API access.
3. Confirm the jobs endpoint reports the intended persistence mode.
4. Run a small preview using disposable test data.
5. Verify Pending/Conflict classification, capacity limits, and dependency constraints.
6. If explicitly approved, test Apply and Rollback on disposable test data.
7. Restart or replace the staging instance and verify job recovery and lock behavior.
8. Check logs for permission errors, persistence write failures, stale locks, and unexpected
   background notification duplication.

Do not run destructive tests against real user tasks or production data.

## 7. Background notification dispatch topology

The notification dispatcher currently uses a process-local 30-second interval.
Atomic Firestore transaction claims and fenced terminal updates are implemented,
with multi-worker race, lease-expiry recovery, and stale-worker tests covered by CI.
PR #38 merged the shared Firestore collection-group due-job snapshot, per-owner hydration
of preferences, subscriptions, and tasks, and persisted class-session / sleep suppression
context. PR #39 added deterministic clock handling and verified that independent workers
discover the same due job from shared Firestore state. Both merged changes passed
post-merge Application CI. PR #40 added fail-closed handling for Admin Firestore write
failures and passed PR plus post-merge Application CI. PR #41 fixed a queue-sync
consistency issue: obsolete jobs are now cancelled in Firestore as well as the local
mirror. PR #41's PR and post-merge Application CI both passed. PR #42 added shared Firestore reads for notification history, dismissal
actions, and suppression context, and passed both PR and post-merge Application CI.
PR #43 made Admin SDK reads for preferences, subscriptions, and tasks fail closed
instead of falling back to stale process-local data when Firestore is unavailable.
PR #43 passed PR and post-merge Application CI. PR #44 cancels a due task notification
when its linked task is absent from the shared dispatch snapshot, preventing a stale
queued push after task deletion or queue/task inconsistency. Its regression test confirms
that no push is sent for a missing task. PR #44 passed PR and post-merge Application CI.
PR #45 moved active task-session lookup and creation onto shared Firestore transactions
for Admin SDK persistence, with concurrent two-store coverage. PR #46 corrected the
session lifecycle so a completed or abandoned session does not block a later start;
concurrent starts are coordinated through a dedicated per-task
`taskSessionLocks/{taskId}` document, separate from task documents that may be synced.
PR #45 and #46 passed PR and post-merge Application CI.
PR #47 aligned notification-store Admin SDK selection with the documented
`PACEFLOW_FIRESTORE_ADMIN_ADC=true` option and added credential-selection tests.
PR #47 passed PR and post-merge Application CI. PR #48 added the staging
verification procedure and release gates. PR #49 added a guarded real-Firestore
two-worker runner that uses an audit sender stub, verifies shared due-job discovery
and the transaction claim race, and does not send a network push; the runner has not
been executed against an approved staging project. PR #50 changed dispatch to claim
each due job immediately before processing it, avoiding lease time being consumed
while earlier jobs in the batch are sent. PR #51 extracted and tested the runner's
environment safety guards. PR #52 added fenced active-lease renewal during push
delivery; if renewal is lost, the worker stops before sending to further devices and
skips the terminal queue update. A push request already in flight cannot be cancelled
by that lease-loss check, so this does not establish exactly-once delivery. PR #53
sets a 20-second Web Push socket inactivity timeout; this is not a total request
deadline. PR #54 reconciled the staging documentation to state that the guarded
runner is available while preserving the requirement for separate staging approval
and real staging evidence. PRs #48-54 passed their applicable PR and post-merge
Application CI checks.

PR #55 refreshed this runbook to reflect the staging-runner limitations, just-in-time claims, lease renewal, and the distinction between the Web Push socket inactivity timeout and a total request deadline. PR #56 hardened local notification runtime-cache durability with atomic writes, surfaced write failures, paused background dispatch while persistence is unhealthy, and made corrupt cache startup fail rather than silently resetting state. PR #57 added structural validation for cache buckets while preserving backward compatibility for missing buckets; this is shape validation, not deep validation of every field. PRs #56 and #57 passed their applicable Application CI checks.

PR #58 added expired-lease checks to Firestore and in-memory terminal-update paths, with deterministic clock coverage; PR #59 added further in-memory expired-lease regression coverage. Both were merged after their PR checks passed, and their post-merge Application CI checks passed. PR #65 corrected sequential batch claiming so each notification lease starts from a fresh per-job timestamp while retaining the batch's deterministic logical clock for due and suppression decisions. PR #66 aligned action-token expiry, successful-delivery timestamps, and retry scheduling with each job's claim/completion time, preventing long earlier sends from shortening later action-token validity or making later retries immediately overdue. Both PRs passed their PR Application CI checks. PR #65 and PR #66 both passed their post-merge Application CI checks. PR #67 updated this release evidence through PR #66; PR #67's post-merge Application CI also passed all steps, including application unit and integration tests. PR #68 corrected the post-merge CI evidence for PRs #65-67; its PR checks and post-merge Application CI run #93 passed. PR #69 fixed Firestore REST fallback subscription reconciliation so a stale remote-active record cannot reactivate a locally deactivated expired subscription after a runtime-cache restart, and added regression coverage for stale remote-active and remote-inactive records. PR #69's PR Application CI run #94 and post-merge Application CI run #95 both passed all steps. This is a single-instance REST-fallback reliability improvement and does not replace the real staging verification required for Admin SDK multi-instance dispatch.

PR #60 corrected the production-dispatch guard comment without changing runtime behavior. PR #61 documented the stable server-side `NOTIFICATION_ACTION_SECRET` requirement for signed action links; no real secret was added or configured. PR #62 requires an exact task-ID match whenever the verifier is given an expected task ID, including an empty-string expectation. PR #63 added a separate-OS-process regression test showing that a configured stable secret verifies across processes and that secret rotation invalidates the token. PRs #60-63 passed their applicable PR and post-merge Application CI checks; PR #63's post-merge run completed successfully with TypeScript validation, frontend build, distribution tests, and application unit/integration tests.

These changes improve local cache failure handling, lease fencing, and action-token verification, but they do not replace real staging verification. PR #78 adds an in-memory runtime-cache regression test for expired notification lease reclaim after a simulated process restart, stale-worker fencing, and persistence of the recovered worker's terminal state across a second restart. Its PR Application CI passed. This is local-cache test coverage only; it does not establish real Firestore lease recovery, deployed process-restart behavior, or external Web Push delivery. PR #80 fixes an in-memory runtime-mirror fencing gap: a worker holding an otherwise valid lease can no longer overwrite a task notification that was cancelled while delivery was in progress. Its regression test claims a job, cancels the task notifications, then verifies that the stale worker's attempted `sent` update leaves the queue item `cancelled`. PR #80's Application CI run #119 and post-merge Application CI run #120 passed. This specifically covers the in-memory store path; it does not establish real Firestore or deployed multi-instance behavior, nor exactly-once external Web Push delivery.  PR #84 adds Firestore-backed regression coverage for cancellation racing with an already-claimed worker. The test confirms that a stale worker's attempted `sent` update cannot overwrite the cancelled status or cancellation reason. PR #84's Application CI run #127 and post-merge Application CI run #128 passed. This uses the shared fake Firestore transaction harness and is not real staging evidence. PR #82 adds a deterministic dispatch regression test for lease loss during an in-flight sender call. It verifies that the worker does not send to later subscriptions and skips its terminal queue update after the lease heartbeat reports loss. PR #82's Application CI run #123 and post-merge Application CI run #124 passed. The test does not cancel a network request already in flight and does not prove exactly-once external delivery. PR #86 adds a regression test for a lease-heartbeat exception during delivery, confirming that the worker performs no further device sends and does not apply a terminal queue update after lease loss. PR #86's Application CI run #132 and post-merge run #134 passed. PR #88 carries that coverage forward and adds a second regression test for subscription cleanup after lease loss: when the sender returns a permanent-failure response after lease renewal fails, the worker does not deactivate the subscription, update the queue, or send to a later device. It also fences response side effects by awaiting any in-flight renewal and checking lease loss before applying them. PR #88's Application CI run #135 passed, and its squash merge is commit `570afb3187802e44277962042874af0e2c75f96b`; post-merge Application CI run #136 passed all jobs. These are automated regression tests and do not establish real Firestore IAM/index behavior, deployed multi-instance correctness, or exactly-once external Web Push delivery.

PR #90 adds stale-snapshot fencing to the in-memory notification claim path: the claim validates the idempotency key, schedule revision, and trigger time against the current queued record and returns the current record with its lease token. Its regression test confirms an outdated worker snapshot cannot claim a revised queue item. PR #91 applies the corresponding current-document behavior to Firestore claims: after validating the worker snapshot and acquiring the lease, the store returns the current Firestore queue record, normalizes timestamps, and preserves worker values for absent legacy fields. Its regression test confirms current task title and notification content are used rather than stale snapshot values. PR #92 fences expired-subscription cleanup against stale snapshots while preserving REST-fallback synchronization of remote inactive state: the REST path resolves the matching cached snapshot and relies on the updatedAt comparison to protect a concurrent local re-registration. Regression coverage verifies both stale cleanup rejection and valid current-snapshot deactivation. PR #90's PR and post-merge Application CI passed. PR #91's PR Application CI run #142 and post-merge run #143 passed. PR #92's final PR Application CI run #145 passed TypeScript validation, frontend build, distribution tests, and all 155 application unit/integration tests; its merge commit is `d673ddf4c975a8b26ce3cee15e05775660bbbd71`, and post-merge Application CI run #146 passed all jobs.

These changes strengthen stale-snapshot and subscription-cleanup fencing. They remain automated regression evidence only and do not establish real Firestore IAM/index behavior, deployed multi-instance correctness, or exactly-once external Web Push delivery.

The guarded two-worker runner remains unexecuted against an approved staging project. The runner's audit sender is a Firestore stub and does not prove external Web Push delivery, expired-lease recovery in the deployed environment, delayed-send behavior beyond the 90-second lease, or process-restart recovery. Keep the multi-instance production dispatcher blocked until the complete staging evidence described in the staging verification document has been reviewed.

The runtime mirror remains process-local and is not a multi-instance source of truth.
The Firestore REST fallback cannot perform a cross-user collection-group query and remains
single-instance only. The Admin SDK path still requires staging verification against the
actual Firestore schema, collection-group query/index behavior, context freshness, and
restart recovery before multi-instance dispatch can be considered production-ready.

Until that staging verification is complete, production background dispatch is
fail-closed by default. To enable it temporarily, the
operator must verify the hosting service is configured for exactly one instance, mount a
persistent volume for the notification runtime cache, and set both:

- `PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE=true`
- `PACEFLOW_NOTIFICATION_RUNTIME_CACHE_PATH=/mounted/persistent/path/notification-runtime.json`

The cache path must point to the mounted persistent volume, not the container temporary
filesystem. If `PACEFLOW_MULTI_INSTANCE=true` or `PACEFLOW_MAX_INSTANCES` is configured
above one (or is invalid), the dispatcher remains disabled even with both settings.
When `PACEFLOW_MAX_INSTANCES` is set, it must be exactly `1`. An absent max-instance
setting is accepted only because the explicit acknowledgement is an operator attestation
that the hosting platform is constrained to one instance. Do not set these values until
the hosting limit and persistent mount have been independently verified. Development
mode continues to run the local dispatcher for testing.

- Do not treat the distribution scheduler's Firestore lock as protection for notification
  dispatch. They are separate subsystems.
- Verify the notification runtime cache's persistence and restart behavior on the actual
  hosting platform. The default cache path is under the operating system temporary
  directory, which must not be assumed to survive instance replacement.
- Treat notification delivery after an instance restart as unverified until the staging
  restart test confirms pending queue recovery.
- Keep scheduled push delivery disabled in multi-instance mode until the Admin SDK
  snapshot/context path has passed staging verification with two independent workers.

This is a code-derived release limitation, not evidence that duplicate notifications are
currently occurring in production. The live instance count and runtime storage configuration
have not been independently verified.

## 8. Production release and rollback

A production release requires explicit approval after staging evidence is reviewed.
Record the source commit, deployed revision, configuration changes, smoke-test result,
and rollback target.

If a release fails, route traffic back to the last known-good revision using the hosting
platform's supported revision controls. Do not delete Firestore data, rotate encryption
keys, alter database IDs, or run migrations as an improvised rollback. Re-check
`storePersistence` after rollback before re-enabling distribution mutations.

## Current release blockers

- The live hosting platform and its effective instance / volume / billing configuration
  have not been independently verified.
- The authenticated production `storePersistence` diagnostic has not yet been reviewed.
- The actual Firestore database `freeTier` eligibility has not been confirmed.
- Shared Firestore due-job snapshots, notification-context hydration, task-session lifecycle,
  Admin ADC selection, actual indexes/IAM, two-worker claims, push delivery, and restart
  recovery still require real staging verification; see issue #33 and
  [Notification Staging Verification](./notification-staging-verification.md).
- The repository does not currently configure a Firebase Emulator Suite test command.
  A guarded real-Firestore two-worker runner is available, but it has not yet been executed
  against an approved staging project. Mocked Firestore tests are not evidence of real
  Admin SDK/index/IAM behavior; see the staging verification procedure.
- No production deployment or production configuration change is authorized by this
  runbook.

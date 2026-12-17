# PaceFlow Notification Staging Verification

This document defines the evidence required before shared Firestore notification dispatch can be considered safe for multi-instance use. It is a test plan, not authorization to deploy or change any environment.

## Safety boundary

- Use a dedicated staging Firebase project and Firestore database that contain only disposable test data.
- Never point this procedure at the production Firebase project/database.
- A staging deployment, staging configuration change, database write, or push-delivery test requires separate approval.
- Do not enable production multi-instance notification dispatch as part of verification.
- Do not paste service-account JSON, access tokens, push subscription endpoints, private keys, or user identifiers into logs, issues, or chat.
- Use Application Default Credentials (ADC) from the staging runtime identity where possible. The notification store now recognizes `PACEFLOW_FIRESTORE_ADMIN_ADC=true`; it does not require a service-account JSON environment variable when ADC is deliberately enabled.
- Keep production dispatch fail-closed. The current production guard requires the explicit single-instance acknowledgement and persistent cache path, and blocks multi-instance mode.

## Current automated coverage and limitation

Application CI covers Firestore behavior through mocked Firestore implementations, including:

- independent workers discovering the same due queue item;
- transaction claims allowing at most one worker to claim a job;
- expired-lease recovery and stale-worker fencing;
- shared preference, subscription, task, and dispatch-context hydration;
- queue synchronization and missing-task cancellation;
- concurrent task-session starts using separate store instances;
- task-session restart after a previous session is completed;
- per-device delivery through the ledger (`notificationLedgerDispatch.test.ts`), each scenario on the in-memory store, the Firestore Admin store over a fake client, and the REST-mode mirror: racing workers, a worker stuck past its lease (its device becomes `unknown` and is never resent; its late answer changes nothing), an outcome that could not be recorded, a claim that could not be saved (nothing sent), retries of retryable devices only, partial delivery, deactivation only after a committed rejection, re-registered devices, legacy and foreign-claimed jobs, and restart from the runtime cache.

These tests do not prove real Firestore Admin SDK behavior, deployed indexes, IAM permissions, database selection, or restart persistence.

There is currently no dedicated Firebase Emulator Suite command in `package.json` or Application CI. However, a guarded real-Firestore two-worker runner is available through `notification:staging:prepare` and `notification:staging:worker`. Do not treat mocked tests as a substitute for running this harness against an approved, dedicated staging project. Do not bypass the production dispatcher guard or add a public test endpoint. It uses Firebase Admin ADC, requires an explicit
staging acknowledgement, requires a project ID different from the checked-in applet
project, and uses a Firestore audit stub instead of sending a network push. It verifies
that two independent worker processes reach the same due-job snapshot barrier, only one
claim reaches the controlled sender, the queue record reaches `sent`, and the job's
per-device ledger (`deliveryCycles/{cycleId}/attempts`) holds exactly one `delivered`
attempt, attempt 1. `prepare` creates the job with a delivery cycle, as the queue store
does; a job without one is never sent.

Use a fresh disposable staging account and a new run ID for every run. Set these common
environment values in both terminals:

```sh
export PACEFLOW_NOTIFICATION_STAGING_ACK=I_CONFIRM_DISPOSABLE_STAGING_ONLY
export PACEFLOW_NOTIFICATION_STAGING_PROJECT_ID=<staging-project-id>
export PACEFLOW_NOTIFICATION_STAGING_DATABASE_ID=<staging-database-id>
export PACEFLOW_NOTIFICATION_STAGING_UID=<fresh-staging-test-user-uid>
export PACEFLOW_NOTIFICATION_STAGING_RUN_ID=notify-stage-20261215-a1
```

Prepare the disposable records once:

```sh
bun run notification:staging:prepare
```

Then start one worker in each of two separate terminals, close together in time:

```sh
export PACEFLOW_NOTIFICATION_STAGING_WORKER_ID=worker-a
bun run notification:staging:worker
```

```sh
export PACEFLOW_NOTIFICATION_STAGING_WORKER_ID=worker-b
bun run notification:staging:worker
```

The workers wait at a Firestore barrier until both have captured the due-job snapshot.
Each then attempts the real Firestore transaction claim. Both commands must complete and
report `verifiedSenderAttemptCount: 1` and `verifiedQueueStatus: "sent"`. Inspect the
run's `workers` and `sendAttempts` subcollections and the queue document for the same
result. The fake subscription uses an `example.invalid` endpoint and the audit stub
writes only a Firestore attempt record, so no external push request is sent.

The runner creates disposable Firestore documents and does not delete them. Use a fresh
staging UID and unique run ID; clean up only those exact staging records after review.
It refuses `NODE_ENV=production`, requires the explicit acknowledgement above, and
refuses to target the project ID in `firebase-applet-config.json`. Do not run it with
production credentials or against production data.

This runner verifies the real Firestore collection-group snapshot, transaction claim,
fenced terminal update, and at-most-one controlled sender invocation. It does not verify
real Web Push delivery, expired-lease recovery, delayed sends beyond the 90-second lease,
or process-restart recovery. Those remain separate release gates requiring an approved
staging test and evidence.

## Preflight

Before any staging deployment or write test:

1. Obtain separate approval for the staging deployment and the exact disposable Firestore project/database.
2. Confirm the staging frontend and backend both target that staging Firebase project. Verify the configured Firestore database ID from the staging deployment configuration without exposing credentials.
3. Confirm the staging runtime identity uses ADC or an explicitly configured service account with only the required Firestore permissions.
4. Set `PACEFLOW_FIRESTORE_ADMIN_ADC=true` only in the staging environment when ADC is the intended credential path.
5. Confirm the staging environment has no production push subscriptions, user data, or production secrets.
6. Confirm production remains unchanged and its notification dispatcher remains fail-closed for multi-instance mode.
7. Record the staging application revision and the non-secret project/database identifiers in the test record.

Do not copy production database contents into staging. Create fresh test-only users, tasks, queue records, and push subscriptions.

## Firestore schema checks

Use a test-only account and verify the following paths are readable/writable by the staging Admin SDK:

| Path | Purpose |
|---|---|
| `users/{uid}/notificationQueue/{jobId}` | Queue records and dispatch lease fields |
| `users/{uid}/pushSubscriptions/{subscriptionId}` | Staging-only push destinations |
| `users/{uid}/notificationPreferences/default` | Notification preferences |
| `users/{uid}/tasks/{taskId}` | Linked task state |
| `users/{uid}/notificationDispatchContext/current` | Class and sleep suppression context |
| `users/{uid}/taskSessions/{sessionId}` | Task work sessions |
| `users/{uid}/taskSessionLocks/{taskId}` | Shared current-session pointer for concurrent starts |

Verify the actual Firestore query paths used by the code:

- Collection-group query on `notificationQueue` filtered by `triggerAtIso <= now`.
- Per-user query of `taskSessions` filtered by `taskId == ...` and `status == active`.
- Per-user reads of preferences, subscriptions, tasks, and dispatch context.

Capture any Firestore index-required error and create only the required staging index. Do not assume index availability from mocked tests.

## Task-session lifecycle checks

Use one disposable task that can be started repeatedly.

1. Start the task once and confirm one active session is stored in `taskSessions`.
2. Confirm the corresponding `taskSessionLocks/{taskId}` document points to that session ID.
3. Submit two concurrent Start Task requests from separate application instances.
4. Confirm both responses resolve to the same active session ID and only one active session exists.
5. Complete or abandon the session using the normal application flow.
6. Start the same task again.
7. Confirm a new session ID is created and the lock document points to the new session.
8. Repeat after task synchronization updates the task document. The separate lock document must continue to coordinate starts.

Expected result: one active session per task, concurrent starts reuse it, and a completed/abandoned session does not prevent a later session.

## Shared notification-dispatch checks

The two-worker runner above covers shared due-job discovery, the claim race, fenced terminal update, and one controlled sender invocation. The remaining checks require additional separately approved staging exercises.

1. Verify real Web Push delivery only to a disposable staging browser/device subscription. This is separate from the runner, which deliberately sends no network request.
2. Simulate an expired lease and confirm a second worker can recover it.
3. Attempt a terminal update from the stale worker and confirm it cannot overwrite the newer worker's state.
4. Repeat with a deliberately delayed sender that exceeds the 90-second lease. Confirm the documented retry/recovery behavior and verify there is no unbounded duplicate delivery.
5. Verify queue cancellation, task deletion, quiet-hours, class-session, sleep-window, and schedule-revision suppression against the real staging documents.
6. Stop a worker while a push is in flight (after its attempt is `in_flight`). After the lease expires, confirm the next worker records that device as `unknown`, sends nothing to it, and finalizes the job from the remaining devices.
7. Confirm the delivery ledger documents exist only under the queue document, carry the job's delivery key, and are not readable or writable by the signed-in client (Firestore rules).

Expected result: at most one current lease holder per job, stale workers cannot mutate the job, and any real push is sent only to a disposable staging destination.

## Restart and recovery checks

1. Create a due-but-not-yet-claimed queue item and a claimed item with a live lease.
2. Restart or replace one staging worker.
3. Confirm the due item remains discoverable.
4. Confirm a live lease is not stolen before expiry.
5. Confirm an expired lease can be recovered after expiry.
6. Confirm the notification runtime cache behavior matches the configured staging topology.
7. Check logs for Admin SDK permission failures, missing indexes, transaction contention, stale lease updates, and unexpected push sends.

## Evidence required for release review

Record only non-secret evidence:

- staging revision and test date;
- confirmation that the database is a dedicated staging database;
- whether ADC or service-account authentication was used, without secret values;
- query/index results;
- number of workers and claim race outcome;
- session IDs may be redacted or hashed;
- lease expiry/recovery and stale-worker outcome;
- controlled push attempt count and delivery result;
- restart recovery result;
- any errors and their resolution.

Do not attach raw Firestore exports, authentication headers, push endpoints, service-account files, or private user data.

## Recorded evidence

### Two-worker claim race, 2026-12-18 (PASS)

- **Revision:** `main` at `3140909` (PR #100).
- **Database:** dedicated staging project `paceflow-staging`, database `(default)` (Firestore Native, asia-southeast1), created for this purpose; separate from production `hip-reach-1kpm1`. Owner approved the test writes and the index creation.
- **Authentication:** the owner's Application Default Credentials on the operator's PC (`gcloud auth application-default login`); no service-account file.
- **Query/index:** the first run (`notify-stage-20261218-a1`) failed in both workers before any claim with `FAILED_PRECONDITION`: the cross-user due query needed an undeclared collection-group index. Fixed in PR #100 (the query now filters `status in [scheduled, snoozed]`; `firestore.indexes.json` declares the composite index `status, triggerAtIso`). The index was created in staging and reached `READY`. Production needs the same index before Admin-mode dispatch.
- **Setup note:** run `notify-stage-20261218-a2` stopped in `prepare` (`ALREADY_EXISTS` on the per-user preferences document), because the UID had been used by run a1; the batch is atomic, so nothing was written. Runs need a fresh UID.
- **Passing run:** `notify-stage-20261218-a3`, synthetic UID `staging-two-worker-20261218-a3`, two worker processes started together on one machine.
  - Both workers reached the snapshot barrier with `snapshotJobCount: 1`.
  - worker-b: `checked 1, sent 1`; worker-a: `checked 0` (its claim found the job already leased).
  - Both verified `verifiedSenderAttemptCount: 1`, `verifiedQueueStatus: "sent"`, and one ledger attempt `delivered`, `attemptNumber: 1`.
  - Sender: Firestore audit stub; no external push request.
- **Not covered by this run:** expired-lease recovery, process restart recovery, delayed sends beyond the 90-second lease, real Web Push delivery, and workers on separate hosts. These remain open checks ("Restart and recovery checks" above); the emulator CI job covers the same scenarios against Firestore Admin on the emulator, which is not the production service.

## Release gate

Production notification dispatch is blocked in code: `PRODUCTION_DISPATCH_STAGING_EVIDENCE` in `server/notifications/notificationDispatchConfig.ts` is `null`, so neither the background dispatcher nor `POST /api/notifications/process-due` runs in production. Enabling it takes a reviewed change that records the evidence reference there, and the deployment must still acknowledge single-instance mode with a persistent runtime cache. Multi-instance production notification dispatch remains blocked until all real staging checks above pass and the evidence is reviewed. Passing Application CI alone is insufficient. Production deployment, production configuration changes, and production database changes each require separate explicit approval.

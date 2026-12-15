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
- task-session restart after a previous session is completed.

These tests do not prove real Firestore Admin SDK behavior, deployed indexes, IAM permissions, database selection, or restart persistence.

There is currently no dedicated Firebase Emulator Suite command in `package.json` or Application CI, and no supported real-Firestore two-worker staging runner. Do not treat the mocked tests as a substitute. Before a real two-worker dispatch test, add or approve a staging-only harness that invokes the actual Firestore store and notification processor with a controlled sender. Do not bypass the production dispatcher guard or add a public test endpoint.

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

These checks require a separately approved staging-only runner that uses the real Admin SDK Firestore store and the actual notification processor. The runner must not expose a public HTTP test endpoint and must use a controlled sender.

1. Create one due notification for a disposable staging task and one staging-only push subscription.
2. Start two independent worker processes with separate worker IDs and the same staging Firestore database.
3. Confirm both workers can discover the due record from the shared collection-group snapshot.
4. Race both workers to claim the same record.
5. Confirm exactly one claim succeeds and the Firestore record contains one current lease owner/token/expiry.
6. Confirm only the lease holder proceeds to the controlled sender.
7. Confirm the terminal update is accepted only for the current lease token.
8. Simulate an expired lease and confirm a second worker can recover it.
9. Attempt a terminal update from the stale worker and confirm it cannot overwrite the newer worker's state.
10. Repeat with a deliberately delayed sender that exceeds the 90-second lease. Confirm the documented retry/recovery behavior and verify there is no unbounded duplicate delivery.
11. Verify queue cancellation, task deletion, quiet-hours, class-session, sleep-window, and schedule-revision suppression against the real staging documents.

Expected result: at most one current lease holder per job, stale workers cannot mutate the job, and only the controlled staging destination receives a push.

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

## Release gate

Multi-instance production notification dispatch remains blocked until all real staging checks above pass and the evidence is reviewed. Passing Application CI alone is insufficient. Production deployment, production configuration changes, and production database changes each require separate explicit approval.

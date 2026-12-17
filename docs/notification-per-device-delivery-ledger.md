# Notification Per-Device Delivery Ledger Design

## Status

Partly implemented, not wired into dispatch. The shared ledger contract, the Firestore Admin and in-memory ledger stores, and the queue's dispatch cycle identity exist. The scheduler does not use the ledger yet (Phase 3). Multi-instance dispatch remains fail-closed pending the real staging verification in issue #33.

## Problem

A notification job can target multiple active push subscriptions. A sender timeout or worker crash can leave the outcome for one endpoint ambiguous even while another endpoint has a known transient rejection. Retrying the whole job can resend to an endpoint that already accepted the first request. A job-level status alone cannot represent these independent outcomes.

The Web Push transport's configured socket inactivity timeout is not a hard end-to-end request deadline. A timeout at the scheduler boundary also does not prove that the remote push service did not accept the request.

## Proposed storage model

Keep device attempt state outside the queue document, in a subcollection per delivery cycle:

`users/{ownerId}/notificationQueue/{jobId}/deliveryCycles/{dispatchCycleId}/attempts/{subscriptionId}`

(An earlier draft used `deliveryAttempts/{subscriptionId}`. No code ever wrote that path; nothing reads or migrates it.)

### Delivery cycle identity

The queue stores own two fields on every queue document, written only through the Firestore Admin SDK (the rules' field allowlist rejects them on REST writes, so REST jobs stay legacy):

- `dispatchGeneration`: 1 for a new document, +1 whenever a rewrite starts a new cycle: making a terminal job dispatchable again, or moving a dispatchable job to a new trigger time (same-document snooze or reschedule). Retries, action markers, dismissal counts, cancellation and queue sync keep it.
- `dispatchCycleId`: a random UUID, replaced every time a new cycle starts, including when a document is created. A queue document that is deleted (which Firestore allows the owner to do) and recreated under the same id starts again at generation 1 but with a new cycle id, so it never reads the old document's orphaned `deliveryCycles` records as its own.

Each record's `deliveryKey` is `{idempotencyKey}#r{scheduleRevision}#g{dispatchGeneration}#c{dispatchCycleId}`, and every ledger operation checks it. Older cycles' records are kept and never overwritten or read as current. A job with no generation or cycle id (legacy), or with only one of them, or a malformed one, fails closed on every ledger operation.

Every dispatch-side queue mutation (claim, lease renewal, terminal update) checks the same identity, so a worker from an earlier cycle, revision or recreated document cannot renew, update or finalize the current one. Starting a new cycle also drops any lease left from the previous cycle.

A record should contain only bounded, operationally necessary fields:

- `subscriptionId`: stable subscription identity derived from the endpoint.
- `state`: `pending`, `in_flight`, `delivered`, `rejected`, or `unknown`.
- `attemptNumber`: monotonically increasing integer for that endpoint.
- `claimedAt`, `completedAt`: server timestamps where available.
- `leaseToken`: token of the job lease that owns the active attempt.
- `httpStatus`: optional response status for a known rejection.
- `errorCode`: bounded, sanitized classification, never endpoint credentials or payload data.

Do not store an unbounded attempt history in the queue document. If historical audit is required later, define a separate retention-bounded event collection rather than appending indefinitely to the current-state record.

## State semantics

| State | Meaning | Automatic retry |
| --- | --- | --- |
| `pending` | No request has been started for the current logical delivery | Yes |
| `in_flight` | A worker claimed the endpoint and may have started the request | No, until resolved |
| `delivered` | The push service returned an accepted/success response | Never |
| `rejected` | A response proves the request was rejected | Only if the classified response is retryable |
| `unknown` | The request may have been accepted, but no conclusive response was observed | Never automatically |

An expired job lease must not cause an `in_flight` endpoint to return to `pending`. Its outcome is ambiguous and must transition to `unknown` under a new, valid lease before any further job processing. This deliberately prefers avoiding duplicate pushes over guaranteed delivery.

## Transaction and fencing requirements

1. Claim the job and endpoint attempt using a Firestore transaction. Validate the current queue revision/idempotency identity, current job lease token, and endpoint attempt state.
2. Persist `in_flight` before making the network request. Network I/O must remain outside Firestore transactions.
3. Persist a conclusive result only through a transaction that verifies the same active job lease token and the matching endpoint attempt token/attempt number.
4. A stale worker must not change endpoint state, deactivate a subscription, or write terminal job state.
5. A worker that discovers an expired `in_flight` attempt must mark it `unknown`; it must not resend it.
6. Apply equivalent semantics to Firestore Admin, Firestore REST fallback where supported, and the in-memory test store. If a backend cannot provide the required atomicity, fail closed rather than silently weakening the guarantee.

The job lease and endpoint attempt claim must be coordinated so two workers cannot both start the same endpoint attempt. The exact transaction boundary and document references must be verified against the current store abstractions before implementation.

## Job aggregation

- Mark the job `sent` when at least one endpoint is `delivered`, while retaining all endpoint states so a later queue scan never resends `delivered` or `unknown` endpoints.
- If no endpoint is delivered and at least one endpoint is `unknown`, do not automatically retry those unknown endpoints. The job may be terminally failed with an explicit ambiguous-outcome classification, or remain in a separately observable partial/needs-review state if the queue model is extended.
- Retry only endpoints whose state is `rejected` with a known retryable classification, plus endpoints still `pending`. Do not turn the whole job back into an undifferentiated scheduled send.
- Permanent subscription rejection (for example, a confirmed gone endpoint) may deactivate that subscription only after the response is committed under the current lease fence.

## Timeout and late-response behavior

A scheduler deadline is not cancellation. The implementation must distinguish:
- transport-level abort/deadline that actually terminates the request, if supported by the selected transport;
- a scheduler watchdog that stops waiting but leaves the request potentially active.

If a request cannot be reliably cancelled, watchdog expiry must record `unknown`. A late response must not overwrite `unknown`, trigger subscription cleanup, or mutate the job after the attempt has been finalized or its lease has been lost. Use a unique attempt token and conditional transaction for every result write.

Do not assume that `Promise.race` cancels the underlying Web Push request. Verify the exact `web-push` transport behavior and whether a hard socket deadline can be installed before choosing the implementation.

## Legacy queue compatibility

Existing jobs have no per-device ledger. Do not blindly replay an existing job into the new model if it may already have attempted delivery. Define a conservative rollout rule:
- new jobs can initialize endpoint records before first delivery;
- existing scheduled jobs may be initialized only where code can prove no prior attempt occurred;
- existing sending/processing or retry jobs without sufficient attempt evidence must be treated conservatively and surfaced for explicit reconciliation, not assumed safe to resend.

The migration/initialization path must be idempotent and lease-fenced.

### A stamped cycle is not proof of no delivery

Until the scheduler dispatches through the ledger, every send goes through the current non-ledger path. A job created by ledger-era code may still be sent, or half-sent before a crash, by that path, and `attempts === 0` does not prove otherwise. So:

- The non-ledger claim (`claimBackgroundJob`) writes `nonLedgerDispatchCycleId` with the cycle id it claimed.
- Every ledger operation refuses a cycle with that marker, permanently. A malformed marker is treated as a claim.
- Rewrites never set or clear the marker. A new cycle (snooze, reschedule) gets a new cycle id that the old marker does not match, so it can start a ledger normally.

Phase 3 must add a separate, ledger-only claim that does not write the marker, and must ship together with this change set. Phase 1 must not be released on its own as a ledger-enabled build, and production dispatch stays disabled until the complete integration and a separate two-worker staging verification are approved.

## Required regression tests

1. Two workers race to claim the same endpoint, only one can enter `in_flight`.
2. Worker crashes after persisting `in_flight`, later worker marks it `unknown` and does not send again.
3. Device A becomes `unknown`, Device B is retryably rejected, and a later run retries B only.
4. One device is `delivered`, another is `rejected`, and subsequent runs never resend the delivered device.
5. A late success or 410 response after timeout cannot overwrite `unknown` or deactivate a subscription.
6. Lease loss before result persistence prevents all stale endpoint and queue mutations.
7. Concurrent subscription re-registration is not deactivated by an old attempt.
8. Admin, REST (where transaction semantics permit), and in-memory paths have matching state-transition tests.
9. Legacy jobs are initialized only under the explicit compatibility rule.
10. Bounded record size and retention/cleanup behavior are tested.
11. A stale worker from an earlier cycle cannot renew, update or finalize the current cycle.
12. A deleted and recreated queue document never reads the old document's ledger records.
13. A cycle claimed by the non-ledger dispatcher never starts a ledger.

## Rollout gates

- Implement and test the shared contract without enabling multi-instance dispatch.
- Ship the cycle identity (Phase 1) and the scheduler's ledger integration (Phase 3) together.
- Define a retention policy for old `deliveryCycles`; nothing deletes them today.
- Verify the Firestore Admin transaction path against the actual staging project, including indexes/IAM and two independent workers.
- Verify process restart and lease expiry with an ambiguous in-flight request.
- Review the operational treatment of unknown outcomes and any manual reconciliation path.
- Keep production dispatch fail-closed until issue #33's real-staging evidence and separate production approval are complete.

## Explicit non-goals

This design does not promise exactly-once external Web Push delivery. It establishes a conservative at-most-one automatic attempt per endpoint when the outcome is ambiguous, at the cost of possible missed delivery. It does not authorize staging or production changes.

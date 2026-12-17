import os from 'node:os';
import path from 'node:path';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import {
  createDefaultNotificationPreferences,
  processDueNotificationsBatch,
} from '../notificationScheduler.ts';
import { FirestoreNotificationStore } from '../notificationStore.ts';
import {
  INITIAL_DISPATCH_GENERATION,
  newDispatchCycleId,
} from '../notificationDeliveryLedger.ts';
import { getFirebaseAppletConfig } from '../../integrations/notion/notionAuth.ts';
import {
  readNotificationStagingConfig,
  type NotificationStagingConfig,
} from './notificationStagingConfig.ts';

const EXPECTED_WORKERS = ['worker-a', 'worker-b'] as const;

function getRunPaths(config: NotificationStagingConfig) {
  const taskId = `staging_${config.runId}`;
  const jobId = `staging_${config.runId}`;
  const base = `users/${config.uid}`;
  const runPath = `${base}/notificationStagingRuns/${config.runId}`;
  return {
    taskId,
    jobId,
    runPath,
    taskPath: `${base}/tasks/${taskId}`,
    jobPath: `${base}/notificationQueue/${jobId}`,
    subscriptionPath: `${base}/pushSubscriptions/staging_${config.runId}`,
    preferencesPath: `${base}/notificationPreferences/default`,
    contextPath: `${base}/notificationDispatchContext/current`,
  };
}

async function prepareRun(
  db: ReturnType<typeof getFirestore>,
  config: NotificationStagingConfig
) {
  const now = new Date();
  const nowIso = now.toISOString();
  const triggerAtIso = new Date(now.getTime() - 60_000).toISOString();
  const paths = getRunPaths(config);
  const preferences = {
    ...createDefaultNotificationPreferences(config.uid),
    enabled: true,
    timezone: 'UTC',
    quietHoursEnabled: false,
    weekendNotificationsEnabled: true,
    enabledTypes: {
      ...createDefaultNotificationPreferences(config.uid).enabledTypes,
      task_starting: true,
    },
  };

  const batch = db.batch();
  batch.create(db.doc(paths.runPath), {
    runId: config.runId,
    ownerId: config.uid,
    projectId: config.projectId,
    databaseId: config.databaseId,
    taskId: paths.taskId,
    jobId: paths.jobId,
    expectedWorkers: [...EXPECTED_WORKERS],
    createdAt: FieldValue.serverTimestamp(),
  });
  batch.create(db.doc(paths.taskPath), {
    ownerId: config.uid,
    id: paths.taskId,
    title: `PaceFlow staging dispatch ${config.runId}`,
    dayDate: nowIso.slice(0, 10),
    estimatedMinutes: 30,
    isDone: false,
    status: 'pending',
    alarmEnabled: true,
    scheduleRevision: 1,
  });
  batch.create(db.doc(paths.preferencesPath), preferences);
  batch.create(db.doc(paths.subscriptionPath), {
    ownerId: config.uid,
    active: true,
    endpoint: `https://example.invalid/paceflow-staging/${config.runId}`,
    keys: { p256dh: 'staging-only-placeholder', auth: 'staging-only-placeholder' },
    deviceLabel: 'PaceFlow staging harness, no network delivery',
  });
  batch.create(db.doc(paths.contextPath), {
    ownerId: config.uid,
    classSessions: [],
    sleepSchedules: [],
    sleepOverrides: [],
  });
  batch.create(db.doc(paths.jobPath), {
    id: paths.jobId,
    ownerId: config.uid,
    taskId: paths.taskId,
    taskTitle: `PaceFlow staging dispatch ${config.runId}`,
    type: 'task_starting',
    idempotencyKey: `staging-${config.runId}`,
    scheduleRevision: 1,
    dayDate: nowIso.slice(0, 10),
    scheduledTime: nowIso.slice(11, 16),
    triggerAtIso,
    title: 'PaceFlow staging dispatch verification',
    body: 'Controlled sender only. No external push is sent.',
    status: 'scheduled',
    attempts: 0,
    // A job the queue store would create: only a stamped cycle is ever sent.
    dispatchGeneration: INITIAL_DISPATCH_GENERATION,
    dispatchCycleId: newDispatchCycleId(),
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  });
  await batch.commit();

  return {
    mode: 'prepared',
    projectId: config.projectId,
    databaseId: config.databaseId,
    runId: config.runId,
    taskPath: paths.taskPath,
    jobPath: paths.jobPath,
    runPath: paths.runPath,
    expectedWorkers: EXPECTED_WORKERS,
    sender: 'Firestore audit stub, no external push request',
  };
}

async function runWorker(
  db: ReturnType<typeof getFirestore>,
  config: NotificationStagingConfig
) {
  const workerId = config.workerId;
  if (!workerId) throw new Error('Worker ID is required.');
  const paths = getRunPaths(config);
  const now = new Date();
  const cachePath = path.join(
    os.tmpdir(),
    `paceflow-notification-staging-${config.runId}-${workerId}.json`
  );
  const store = new FirestoreNotificationStore(cachePath, {
    adminDb: db,
    projectId: config.projectId,
    databaseId: config.databaseId,
  });

  const snapshot = await store.listDueDispatchSnapshot(now);
  const jobs = snapshot.jobs.filter((job) => job.id === paths.jobId);
  if (jobs.length !== 1) {
    throw new Error(
      `Expected one due staging job in the shared snapshot, found ${jobs.length}.`
    );
  }

  const workerRef = db.doc(`${paths.runPath}/workers/${workerId}`);
  await workerRef.create({
    workerId,
    readyAt: FieldValue.serverTimestamp(),
    snapshotJobIds: jobs.map((job) => job.id),
  });

  const deadline = Date.now() + 60_000;
  let bothWorkersReady = false;
  while (Date.now() < deadline) {
    const [workerASnapshot, workerBSnapshot] = await Promise.all([
      db.doc(`${paths.runPath}/workers/worker-a`).get(),
      db.doc(`${paths.runPath}/workers/worker-b`).get(),
    ]);
    if (workerASnapshot.exists && workerBSnapshot.exists) {
      bothWorkersReady = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!bothWorkersReady) {
    throw new Error('Timed out waiting for both independent staging workers to reach the claim barrier.');
  }

  const result = await processDueNotificationsBatch({
    ...snapshot,
    jobs,
    now,
    sender: async () => {
      await db.doc(`${paths.runPath}/sendAttempts/${workerId}`).create({
        workerId,
        jobId: paths.jobId,
        attemptedAt: FieldValue.serverTimestamp(),
        sender: 'staging-firestore-audit-stub',
      });
      return { ok: true, statusCode: 201 };
    },
    ledger: store.getDeliveryLedger(),
    getClaimTime: () => new Date(),
    claimJob: (job, claimNow) => store.claimBackgroundJob(job, workerId, claimNow, 90_000),
    onUpdateJob: (job, patch) => store.applyBackgroundJobUpdate(job, patch),
    onDeactivateSubscription: (subscription) =>
      store.deactivateBackgroundSubscription(subscription),
  });

  await workerRef.set({
    workerId,
    completedAt: FieldValue.serverTimestamp(),
    result,
  }, { merge: true });

  const completionDeadline = Date.now() + 60_000;
  let bothWorkersComplete = false;
  while (Date.now() < completionDeadline) {
    const [workerASnapshot, workerBSnapshot] = await Promise.all([
      db.doc(`${paths.runPath}/workers/worker-a`).get(),
      db.doc(`${paths.runPath}/workers/worker-b`).get(),
    ]);
    const workerAComplete = Boolean(workerASnapshot.data()?.completedAt);
    const workerBComplete = Boolean(workerBSnapshot.data()?.completedAt);
    if (workerAComplete && workerBComplete) {
      bothWorkersComplete = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!bothWorkersComplete) {
    throw new Error('Timed out waiting for both staging workers to finish.');
  }

  const [attemptsSnapshot, finalJobSnapshot] = await Promise.all([
    db.collection(`${paths.runPath}/sendAttempts`).get(),
    db.doc(paths.jobPath).get(),
  ]);
  const finalStatus = finalJobSnapshot.data()?.status;
  if (attemptsSnapshot.size !== 1 || finalStatus !== 'sent') {
    throw new Error(
      `Expected exactly one controlled sender attempt and a sent queue record; got ${attemptsSnapshot.size} attempts and status ${String(finalStatus)}.`
    );
  }
  // The per-device ledger must show the same single delivery.
  const cycleId = String(finalJobSnapshot.data()?.dispatchCycleId ?? '');
  const ledgerSnapshot = await db
    .collection(`${paths.jobPath}/deliveryCycles/${cycleId}/attempts`)
    .get();
  const ledgerAttempts = ledgerSnapshot.docs.map((doc) => ({
    state: doc.data().state,
    attemptNumber: doc.data().attemptNumber,
  }));
  if (
    ledgerAttempts.length !== 1 ||
    ledgerAttempts[0].state !== 'delivered' ||
    ledgerAttempts[0].attemptNumber !== 1
  ) {
    throw new Error(
      `Expected one delivered ledger attempt (attempt 1); got ${JSON.stringify(ledgerAttempts)}.`
    );
  }

  return {
    mode: 'worker-complete',
    workerId,
    runId: config.runId,
    snapshotJobCount: jobs.length,
    result,
    verifiedSenderAttemptCount: attemptsSnapshot.size,
    verifiedQueueStatus: finalStatus,
    verifiedLedgerAttempts: ledgerAttempts,
    sender: 'Firestore audit stub, no external push request',
  };
}

async function main() {
  const mode = process.argv[2];
  if (mode !== 'prepare' && mode !== 'worker') {
    throw new Error('Usage: notificationStagingRunner.ts prepare|worker');
  }

  const config = readNotificationStagingConfig(
    process.env,
    mode,
    getFirebaseAppletConfig().projectId
  );
  const appName = `paceflow-notification-staging-${config.runId}-${mode}-${config.workerId ?? 'setup'}`;
  const app = initializeApp({
    credential: applicationDefault(),
    projectId: config.projectId,
  }, appName);
  try {
    const db = getFirestore(app, config.databaseId);
    const result = mode === 'prepare'
      ? await prepareRun(db, config)
      : await runWorker(db, config);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await deleteApp(app);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Notification staging runner failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
});

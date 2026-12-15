export type NotificationStagingEnvironment = Record<string, string | undefined>;
export type NotificationStagingMode = 'prepare' | 'worker';

const EXPECTED_WORKERS = ['worker-a', 'worker-b'] as const;
const REQUIRED_ACK = 'I_CONFIRM_DISPOSABLE_STAGING_ONLY';

export interface NotificationStagingConfig {
  projectId: string;
  databaseId: string;
  uid: string;
  runId: string;
  workerId?: (typeof EXPECTED_WORKERS)[number];
}

function requiredEnv(env: NotificationStagingEnvironment, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function readNotificationStagingConfig(
  env: NotificationStagingEnvironment,
  mode: NotificationStagingMode,
  configuredAppProjectId: string
): NotificationStagingConfig {
  if (env.PACEFLOW_NOTIFICATION_STAGING_ACK !== REQUIRED_ACK) {
    throw new Error(
      `Refusing to run without PACEFLOW_NOTIFICATION_STAGING_ACK=${REQUIRED_ACK}`
    );
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('Run this staging-only tool outside NODE_ENV=production.');
  }

  const projectId = requiredEnv(env, 'PACEFLOW_NOTIFICATION_STAGING_PROJECT_ID');
  const databaseId = requiredEnv(env, 'PACEFLOW_NOTIFICATION_STAGING_DATABASE_ID');
  const uid = requiredEnv(env, 'PACEFLOW_NOTIFICATION_STAGING_UID');
  const runId = requiredEnv(env, 'PACEFLOW_NOTIFICATION_STAGING_RUN_ID');

  if (projectId === configuredAppProjectId) {
    throw new Error(
      'The staging project must differ from the project in firebase-applet-config.json.'
    );
  }
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) {
    throw new Error('Staging UID must contain only letters, numbers, underscores, or hyphens.');
  }
  if (!/^[a-zA-Z0-9_-]{6,48}$/.test(runId)) {
    throw new Error('Staging run ID must be 6-48 letters, numbers, underscores, or hyphens.');
  }

  if (mode === 'prepare') return { projectId, databaseId, uid, runId };

  const workerId = requiredEnv(env, 'PACEFLOW_NOTIFICATION_STAGING_WORKER_ID');
  if (!EXPECTED_WORKERS.includes(workerId as (typeof EXPECTED_WORKERS)[number])) {
    throw new Error('Worker ID must be exactly worker-a or worker-b.');
  }
  return {
    projectId,
    databaseId,
    uid,
    runId,
    workerId: workerId as (typeof EXPECTED_WORKERS)[number],
  };
}

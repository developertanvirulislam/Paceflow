export type NotificationDispatchEnvironment = Record<string, string | undefined>;

export function shouldRunBackgroundNotificationDispatcher(
  env: NotificationDispatchEnvironment,
  isProduction: boolean
): boolean {
  if (!isProduction) return true;

  // Until shared Firestore claims are implemented, production dispatch must be
  // explicitly opted into only after the operator verifies one instance and a
  // persistent runtime-cache mount.
  if (env.PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE !== 'true') return false;
  if (!env.PACEFLOW_NOTIFICATION_RUNTIME_CACHE_PATH?.trim()) return false;
  if (env.PACEFLOW_MULTI_INSTANCE === 'true') return false;

  const configuredMaxInstances = env.PACEFLOW_MAX_INSTANCES?.trim();
  if (configuredMaxInstances) {
    const maxInstances = Number(configuredMaxInstances);
    if (!Number.isInteger(maxInstances) || maxInstances !== 1) return false;
  }

  return true;
}

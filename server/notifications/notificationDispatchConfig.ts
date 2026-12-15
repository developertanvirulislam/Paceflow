export type NotificationDispatchEnvironment = Record<string, string | undefined>;

export function shouldRunBackgroundNotificationDispatcher(
  env: NotificationDispatchEnvironment,
  isProduction: boolean
): boolean {
  if (!isProduction) return true;

  // Shared Firestore claims and lease fencing are implemented, but real
  // multi-worker staging verification is still a release gate. Keep production
  // dispatch fail-closed until that evidence is reviewed; this opt-in remains
  // limited to an operator-verified single instance with a persistent cache.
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

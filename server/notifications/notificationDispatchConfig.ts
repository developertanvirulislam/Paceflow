export type NotificationDispatchEnvironment = Record<string, string | undefined>;

/**
 * Reviewed reference to the passed two-worker staging verification of the
 * per-device delivery ledger (docs/notification-staging-verification.md).
 * While it is null, production never dispatches notifications, whatever the
 * environment says: enabling production dispatch takes a reviewed code change
 * that records the evidence here, not a configuration flag.
 */
export const PRODUCTION_DISPATCH_STAGING_EVIDENCE: string | null = null;

export function shouldRunBackgroundNotificationDispatcher(
  env: NotificationDispatchEnvironment,
  isProduction: boolean,
  stagingEvidence: string | null = PRODUCTION_DISPATCH_STAGING_EVIDENCE
): boolean {
  if (!isProduction) return true;

  // Hard block until the staging evidence above is recorded and reviewed.
  if (!stagingEvidence?.trim()) return false;

  // Even then, only an operator-verified single instance with a persistent
  // runtime cache may dispatch: multi-instance dispatch is not verified.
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

import type { ConnectionReadiness } from './types';

export const HERMES_INSTALL_DOCS_URL = 'https://hermes-agent.nousresearch.com/docs';

/**
 * True when at least one required readiness check is failing and the conditional
 * first-run checklist should appear on an empty new chat.
 *
 * Returns `false` when readiness has not loaded yet or when every required check passes
 * (zero wizard tax on healthy installs). Bridge plugin status is optional and never
 * triggers the checklist on its own.
 */
export function needsReadinessAttention(readiness: ConnectionReadiness | null | undefined): boolean {
  if (!readiness) return false;
  if (readiness.isLocal && readiness.hermesInstalled === false) return true;
  if (!readiness.connected) return true;
  if (!readiness.modelReady) return true;
  return false;
}

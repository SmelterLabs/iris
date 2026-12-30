/** How the account surfaces read a host's credential pool. */
import type { ModelOptionsResponse, ModelProviderOption, PooledAccount, ProviderAccountPool } from './types';

/** Hermes marks a login it can no longer use as `dead`; the account itself may be fine. */
export function isSignedOut(account: PooledAccount): boolean {
  return account.status === 'error' && /^dead\b/i.test(account.statusDetail ?? '');
}

export function accountStatusText(account: PooledAccount): string {
  return isSignedOut(account) ? 'Signed out on this gateway' : (account.statusDetail ?? account.status);
}

/** Hermes labels a credential it read from the environment with the variable's name. */
const ENV_VARIABLE_NAME = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

/** Whether a provider is listed openly: it has accounts to choose from, or is one the user signed in to. */
export function isAccountProvider(pool: ProviderAccountPool): boolean {
  return (
    pool.accounts.length > 1 ||
    pool.accounts.some((a) => a.authType === 'oauth' && !ENV_VARIABLE_NAME.test(a.label))
  );
}

/** Signed-in subscriptions that run through their own program and have no entry in the pool. */
export function signInsOutsidePool(
  options: ModelOptionsResponse | undefined,
  pools: ProviderAccountPool[],
): ModelProviderOption[] {
  const pooled = new Set(pools.map((p) => p.provider));
  return (options?.providers ?? []).filter(
    (p) => p.authenticated === true && p.authType === 'external_process' && !pooled.has(p.slug),
  );
}

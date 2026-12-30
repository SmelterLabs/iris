/**
 * Pure joining and presentation helpers for Settings → Providers & accounts.
 * Combines provider sign-in views, credential-pool accounts, and custom endpoints
 * without duplicating local/custom endpoints across groups.
 */
import { isAccountProvider, signInsOutsidePool } from '../accountPool';
import type {
  ModelOptionsResponse,
  ModelProviderOption,
  ProviderAccountPool,
  ProviderAuthSnapshot,
} from '../types';
import { buildProviderViews, isProminent, type ProviderView } from './providerAuth';

export interface JoinedProvider {
  view: ProviderView;
  /** Matching credential-pool accounts when Hermes reports a pool for this provider. */
  pool: ProviderAccountPool | null;
  /** True when the provider has account rows to display beneath it (OAuth or multi-account pool). */
  showAccounts: boolean;
  /** True when the sign-in lives outside Hermes's pool (external CLI process). */
  outsidePool: boolean;
}

export interface ProvidersAccountsGroups {
  /** Signed-in, expired, errored, default, or pooled providers (never custom endpoints). */
  signedIn: JoinedProvider[];
  /** Non-custom providers that are not signed in. */
  notSignedIn: JoinedProvider[];
  /** Custom / user-defined endpoints from the model catalog (shown once under Local and custom). */
  customCatalog: ModelProviderOption[];
}

/** Human-friendly choice rank for a pooled account (0 → "First choice", 1 → "Second choice", …). */
export function accountChoiceLabel(index: number): string {
  switch (index) {
    case 0:
      return 'First choice';
    case 1:
      return 'Second choice';
    case 2:
      return 'Third choice';
    default:
      return `Choice ${index + 1}`;
  }
}

/** Terminal command that adds another pooled account for a provider on this gateway/profile. */
export function addAccountCommand(providerId: string, profile: string | null): string {
  const name = (profile ?? '').trim();
  const base = name ? `hermes -p ${name}` : 'hermes';
  return `${base} auth add ${providerId}`;
}

function syntheticPoolView(pool: ProviderAccountPool, profile: string | null): ProviderView {
  return {
    id: pool.provider,
    name: pool.name,
    state: 'signed_in',
    hint: null,
    detail: null,
    expiry: null,
    modelCount: 0,
    models: [],
    isCurrent: false,
    isUserDefined: false,
    canDeviceLogin: false,
    canSetApiKey: false,
    keyEnv: null,
    command: addAccountCommand(pool.provider, profile),
    docsUrl: null,
    capabilityNote:
      'Accounts are managed in the credential pool on this gateway. Add another account from a terminal there.',
  };
}

/**
 * Join the gateway's model catalog, bridge sign-in status, and credential pool into the
 * three display groups: Signed in, Local and custom (catalog side), and Not signed in.
 */
export function joinProviderAccounts(
  options: ModelOptionsResponse | null,
  auth: ProviderAuthSnapshot | null,
  pools: readonly ProviderAccountPool[],
  ctx: { profile: string | null; now: number },
): ProvidersAccountsGroups {
  const allViews = buildProviderViews(options, auth, ctx);
  const poolById = new Map<string, ProviderAccountPool>();
  for (const pool of pools) {
    poolById.set(pool.provider.toLowerCase(), pool);
  }
  const outsideSlugs = new Set(
    signInsOutsidePool(options ?? undefined, [...pools]).map((p) => p.slug.toLowerCase()),
  );

  const customCatalog = (options?.providers ?? []).filter((p) => p.isUserDefined);
  const signedIn: JoinedProvider[] = [];
  const notSignedIn: JoinedProvider[] = [];
  const seen = new Set<string>();

  for (const view of allViews) {
    // Custom endpoints appear once in the Local and custom group, never in Signed in / Not signed in.
    if (view.isUserDefined) continue;
    const key = view.id.toLowerCase();
    seen.add(key);
    const pool = poolById.get(key) ?? null;
    const showAccounts = Boolean(pool && isAccountProvider(pool));
    const entry: JoinedProvider = {
      view,
      pool,
      showAccounts,
      outsidePool: outsideSlugs.has(key),
    };
    if (isProminent(view) || (pool !== null && pool.accounts.length > 0)) {
      signedIn.push(entry);
    } else {
      notSignedIn.push(entry);
    }
  }

  // Keep any pooled provider that the catalog/auth snapshot did not list so no account is hidden.
  for (const pool of pools) {
    const key = pool.provider.toLowerCase();
    if (seen.has(key) || pool.accounts.length === 0) continue;
    seen.add(key);
    signedIn.push({
      view: syntheticPoolView(pool, ctx.profile),
      pool,
      showAccounts: isAccountProvider(pool),
      outsidePool: false,
    });
  }

  return { signedIn, notSignedIn, customCatalog };
}

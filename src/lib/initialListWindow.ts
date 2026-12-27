/**
 * Bounded initial windowing for sub-agent and finished background-task lists.
 *
 * Small lists (`<= INITIAL_VISIBLE_ROWS`) pass through untouched with zero extra
 * allocations or UI chrome. Larger lists render an initial window while keeping
 * every active/running row visible, and auto-expand to include a selected row.
 */

/** Rows rendered initially before offering "Show more" / "Show all". */
export const INITIAL_VISIBLE_ROWS = 40;

/** Additional rows revealed per "Show more" click. */
export const VISIBLE_ROWS_STEP = 80;

export interface InitialListWindow<T> {
  visible: readonly T[];
  hiddenCount: number;
}

export interface WindowedGroup<G, T> {
  group: G;
  visibleItems: readonly T[];
}

export interface InitialGroupWindow<G, T> {
  groups: readonly WindowedGroup<G, T>[];
  visibleCount: number;
  hiddenCount: number;
}

/**
 * Slice `items` to at most `limit` rows while preserving relative order and never
 * hiding any item where `isAlwaysVisible(item)` is true (e.g. active/running rows).
 */
export function sliceInitialListWindow<T>(
  items: readonly T[],
  limit: number,
  isAlwaysVisible?: (item: T) => boolean,
): InitialListWindow<T> {
  if (items.length <= limit) {
    return { visible: items, hiddenCount: 0 };
  }
  if (!isAlwaysVisible) {
    const take = Math.max(0, limit);
    return { visible: items.slice(0, take), hiddenCount: items.length - take };
  }

  let alwaysCount = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (isAlwaysVisible(items[i])) alwaysCount += 1;
  }
  if (alwaysCount >= items.length) {
    return { visible: items, hiddenCount: 0 };
  }

  const otherBudget = Math.max(0, limit - alwaysCount);
  const visible: T[] = [];
  let otherTaken = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (isAlwaysVisible(item)) {
      visible.push(item);
    } else if (otherTaken < otherBudget) {
      visible.push(item);
      otherTaken += 1;
    }
  }
  return { visible, hiddenCount: items.length - visible.length };
}

/**
 * Minimum window limit needed so `selectedId` is included in `sliceInitialListWindow`
 * without skipping earlier rows. Returns `0` when no expansion is needed.
 */
export function requiredWindowLimit<T>(
  items: readonly T[],
  selectedId: string | null | undefined,
  getId: (item: T) => string,
  isAlwaysVisible?: (item: T) => boolean,
): number {
  if (!selectedId || items.length === 0) return 0;
  let selectedIndex = -1;
  for (let i = 0; i < items.length; i += 1) {
    if (getId(items[i]) === selectedId) {
      selectedIndex = i;
      break;
    }
  }
  if (selectedIndex === -1) return 0;
  if (!isAlwaysVisible) return selectedIndex + 1;
  if (isAlwaysVisible(items[selectedIndex])) return 0;

  let alwaysCount = 0;
  let otherUpToSelected = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (isAlwaysVisible(items[i])) {
      alwaysCount += 1;
    } else if (i <= selectedIndex) {
      otherUpToSelected += 1;
    }
  }
  return alwaysCount + otherUpToSelected;
}

/**
 * Slice a grouped list (such as earlier agent-pane runs) to at most `limit` total rows.
 */
export function sliceInitialGroupWindow<G, T>(
  groups: readonly G[],
  getItems: (group: G) => readonly T[],
  totalCount: number,
  limit: number,
): InitialGroupWindow<G, T> {
  if (totalCount <= limit) {
    return {
      groups: groups.map((group) => ({ group, visibleItems: getItems(group) })),
      visibleCount: totalCount,
      hiddenCount: 0,
    };
  }
  const result: WindowedGroup<G, T>[] = [];
  let shown = 0;
  const cap = Math.max(0, limit);
  for (let i = 0; i < groups.length && shown < cap; i += 1) {
    const group = groups[i];
    const items = getItems(group);
    if (items.length === 0) continue;
    const remaining = cap - shown;
    const visibleItems = items.length <= remaining ? items : items.slice(0, remaining);
    result.push({ group, visibleItems });
    shown += visibleItems.length;
  }
  return {
    groups: result,
    visibleCount: shown,
    hiddenCount: Math.max(0, totalCount - shown),
  };
}

/**
 * Minimum window limit needed so `selectedId` is included in `sliceInitialGroupWindow`.
 */
export function requiredGroupWindowLimit<G, T>(
  groups: readonly G[],
  getItems: (group: G) => readonly T[],
  selectedId: string | null | undefined,
  getId: (item: T) => string,
): number {
  if (!selectedId || groups.length === 0) return 0;
  let seen = 0;
  for (let i = 0; i < groups.length; i += 1) {
    const items = getItems(groups[i]);
    for (let j = 0; j < items.length; j += 1) {
      seen += 1;
      if (getId(items[j]) === selectedId) return seen;
    }
  }
  return 0;
}

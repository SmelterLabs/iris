/**
 * Cached `Intl.Collator` comparator for case- and accent-insensitive string sorting.
 *
 * Calling `a.localeCompare(b, undefined, { sensitivity: 'base' })` inside `Array.prototype.sort`
 * re-parses the options object on every comparison (O(N log N) ICU lookups). Reusing a single
 * module-level `Intl.Collator` preserves exact ECMA-402 collation order without per-call setup.
 *
 * Note: single-argument `a.localeCompare(b)` without options already hits V8's internal default
 * collator fast path and does not need a JS wrapper.
 */

const baseCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

/** Case- and accent-insensitive comparison matching `a.localeCompare(b, undefined, { sensitivity: 'base' })`. */
export const compareTextBase: (a: string, b: string) => number = baseCollator.compare;

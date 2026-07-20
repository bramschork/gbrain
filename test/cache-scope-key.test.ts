/**
 * Query-cache scope key (federation hardening).
 *
 * A federated search reads a different graph than a single-source one, so
 * the semantic cache must key them apart. `cacheScopeKey` produces an
 * order-independent key for federated scopes, keeps scalar single-source
 * keys unchanged, and keys the UNSCOPED case on a reserved sentinel.
 *
 * HISTORY OF THE UNSCOPED CASE: the v0.42.34.0 fix deliberately collapsed
 * `{}` to `'default'` ("single-source unchanged") to preserve single-source
 * cache hit-rate — and this file pinned that collapse as intended behavior.
 * Nobody noticed that a trusted-local `__all__` query ALSO arrives as `{}`
 * (resolveRequestedScope maps it to the empty scope), so on a multi-source
 * brain a whole-brain result set and a genuinely-'default'-scoped result set
 * shared one cache row and cross-served each other — deterministic
 * wrong-scope results in both directions. The collapse was therefore wrong,
 * not a compatibility feature: `{}` means "no source filter" (whole brain),
 * while `'default'` names a real, usually-tiny source. The pinned assertion
 * below now asserts the sentinel instead. Pre-existing ambiguous
 * `'default'`-keyed rows are purged by migration v124.
 */

import { describe, test, expect } from 'bun:test';
import { cacheScopeKey, UNSCOPED_CACHE_SCOPE_KEY } from '../src/core/search/hybrid.ts';
import { SOURCE_ID_RE } from '../src/core/source-id.ts';

describe('cacheScopeKey', () => {
  test('unscoped → reserved sentinel, NOT the real default source', () => {
    expect(cacheScopeKey(undefined)).toBe('__unscoped__');
    expect(cacheScopeKey({})).toBe(UNSCOPED_CACHE_SCOPE_KEY);
    // The whole point of the fix: an unscoped (whole-brain) row can never
    // be served to a 'default'-scoped read, and vice versa.
    expect(cacheScopeKey({})).not.toBe(cacheScopeKey({ sourceId: 'default' }));
  });

  test('sentinel cannot collide with any real source id', () => {
    // SOURCE_ID_RE rejects underscores, so no registered source can be
    // named '__unscoped__' (same reservation trick as '__set__:' below).
    expect(SOURCE_ID_RE.test(UNSCOPED_CACHE_SCOPE_KEY)).toBe(false);
  });

  test('scalar sourceId → itself (single-source unchanged)', () => {
    expect(cacheScopeKey({ sourceId: 'host' })).toBe('host');
    expect(cacheScopeKey({ sourceId: 'default' })).toBe('default');
  });

  test('federated sourceIds → order-independent set key', () => {
    const k1 = cacheScopeKey({ sourceIds: ['team-b', 'team-a', 'host'] });
    const k2 = cacheScopeKey({ sourceIds: ['host', 'team-a', 'team-b'] });
    expect(k1).toBe(k2); // order does not matter
    expect(k1).toBe('__set__:host,team-a,team-b');
  });

  test('different source-sets do NOT share a key', () => {
    const a = cacheScopeKey({ sourceIds: ['host', 'team-a'] });
    const b = cacheScopeKey({ sourceIds: ['host', 'team-b'] });
    expect(a).not.toBe(b);
  });

  test('federated set key is distinct from any single scalar key', () => {
    const set = cacheScopeKey({ sourceIds: ['host'] });
    const scalar = cacheScopeKey({ sourceId: 'host' });
    expect(set).not.toBe(scalar); // a 1-element set still cannot serve a scalar read
  });

  test('idempotent on an already-computed key (lookup/store re-apply it)', () => {
    // SemanticQueryCache.lookup/store route their sourceId default through
    // cacheScopeKey; callers that already computed a key pass it straight
    // through unchanged.
    expect(cacheScopeKey({ sourceId: cacheScopeKey({}) })).toBe(UNSCOPED_CACHE_SCOPE_KEY);
    expect(cacheScopeKey({ sourceId: cacheScopeKey({ sourceId: 'host' }) })).toBe('host');
  });
});

/**
 * Federated cross-source default search — the `federated` flag's documented
 * contract ("participates in cross-source default search": schema.sql,
 * `sources federate`, operations.ts sources-op param docs,
 * docs/architecture/brains-and-sources.md, and the header of
 * test/multi-source-integration.test.ts) finally implemented on the read path.
 *
 * Mechanism: when the 6-tier source resolver falls through to the tier-6
 * 'seed_default' fallback (no --source / env / dotfile / path-match /
 * sources.default; 2+ non-default sources so tier 5.5 declines), trusted-
 * local context builders attach `federatedReadSourceIds` (from
 * `resolveFederatedReadScope`) and `sourceScopeOpts` expands READS to that
 * set. Writes never consume it; remote scopes are unchanged (triple gate:
 * remote===false, tier==='seed_default', non-empty set).
 *
 * Brain fixture: sources
 *   - 'default'   federated=true (the seed shape), 0 pages
 *   - 'fed-a'     federated=true, 1 page (+ chunk, tag)
 *   - 'fed-b'     federated=true, 1 page (+ chunk, links to fed-a)
 *   - 'isolated'  federated=false (flag absent → isolated, per
 *                 isSourceFederated: missing means NOT federated), 1 page
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  operations,
  sourceScopeOpts,
  linkReadScopeOpts,
  resolveRequestedScope,
  resolveCodeIntelScope,
  type OperationContext,
} from '../src/core/operations.ts';
import { resolveFederatedReadScope } from '../src/core/source-resolver.ts';

let engine: PGLiteEngine;

const searchOp = operations.find(o => o.name === 'search')!;
const listPagesOp = operations.find(o => o.name === 'list_pages')!;
const getPageOp = operations.find(o => o.name === 'get_page')!;
const getTagsOp = operations.find(o => o.name === 'get_tags')!;
const getLinksOp = operations.find(o => o.name === 'get_links')!;
const getBacklinksOp = operations.find(o => o.name === 'get_backlinks')!;
const putPageOp = operations.find(o => o.name === 'put_page')!;

const FED_SET = ['default', 'fed-a', 'fed-b'];

/** Trusted-local ctx as src/cli.ts makeContext builds it on the tier-6 fallback. */
function bareLocalCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine: engine as any,
    config: {} as any,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    dryRun: false,
    remote: false,
    sourceId: 'default',
    sourceTier: 'seed_default',
    federatedReadSourceIds: FED_SET,
    ...overrides,
  };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
}, 60_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config) VALUES
       ('fed-a', 'fed-a', '{"federated": true}'),
       ('fed-b', 'fed-b', '{"federated": true}'),
       ('isolated', 'isolated', '{}')
     ON CONFLICT (id) DO NOTHING`,
  );
  for (const [slug, sourceId, text] of [
    ['notes/alpha', 'fed-a', 'zebrafish payload alpha'],
    ['notes/beta', 'fed-b', 'zebrafish payload beta'],
    ['notes/hidden', 'isolated', 'zebrafish payload hidden'],
  ] as const) {
    await engine.putPage(slug, {
      type: 'note', title: slug, compiled_truth: text, frontmatter: {},
    }, { sourceId });
    const [row] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = $1 AND source_id = $2`, [slug, sourceId],
    );
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) VALUES ($1, 0, $2, 'compiled_truth')`,
      [row.id, text],
    );
  }
  await engine.addTag('notes/alpha', 'alpha-tag', { sourceId: 'fed-a' });
  // Force the search op down the deterministic keyword path (no embedding
  // provider in unit tests).
  await engine.setConfig('search.mcp_keyword_only', 'true');
});

describe('resolveFederatedReadScope', () => {
  test('returns the federated set incl. default (its own flag is true from the seed)', async () => {
    const ids = await resolveFederatedReadScope(engine as any);
    expect(ids?.sort()).toEqual(['default', 'fed-a', 'fed-b']);
  });

  test('missing federated flag means ISOLATED (no COALESCE-to-true)', async () => {
    const ids = await resolveFederatedReadScope(engine as any);
    expect(ids).not.toContain('isolated');
  });

  test("respects default's OWN flag (sources isolate default)", async () => {
    await engine.executeRaw(`UPDATE sources SET config = '{"federated": false}' WHERE id = 'default'`);
    const ids = await resolveFederatedReadScope(engine as any);
    expect(ids?.sort()).toEqual(['fed-a', 'fed-b']);
  });

  test('archived federated sources are excluded', async () => {
    await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'fed-b'`);
    const ids = await resolveFederatedReadScope(engine as any);
    expect(ids?.sort()).toEqual(['default', 'fed-a']);
  });

  test('null when no NON-default federated source exists (single-source brains keep scalar scope)', async () => {
    await engine.executeRaw(`UPDATE sources SET config = '{}' WHERE id IN ('fed-a', 'fed-b')`);
    expect(await resolveFederatedReadScope(engine as any)).toBeNull();
  });
});

describe('sourceScopeOpts — triple gate', () => {
  test('bare trusted-local fallback → federated sourceIds', () => {
    expect(sourceScopeOpts(bareLocalCtx())).toEqual({ sourceIds: FED_SET });
  });

  test('remote ctx never expands, even if the field is (wrongly) populated', () => {
    const scope = sourceScopeOpts(bareLocalCtx({ remote: true }));
    expect(scope).toEqual({ sourceId: 'default' });
  });

  test("explicitly requested 'default' (non-fallback tier) stays scalar", () => {
    expect(sourceScopeOpts(bareLocalCtx({ sourceTier: 'flag' }))).toEqual({ sourceId: 'default' });
    expect(sourceScopeOpts(bareLocalCtx({ sourceTier: 'brain_default' }))).toEqual({ sourceId: 'default' });
  });

  test('a remote federated grant still wins over everything', () => {
    const scope = sourceScopeOpts(bareLocalCtx({
      remote: true,
      auth: { token: 't', clientId: 'c', scopes: [], allowedSources: ['granted'] },
    }));
    expect(scope).toEqual({ sourceIds: ['granted'] });
  });

  test('no expansion fields → pre-fix scalar behavior unchanged', () => {
    const scope = sourceScopeOpts(bareLocalCtx({ sourceTier: undefined, federatedReadSourceIds: undefined }));
    expect(scope).toEqual({ sourceId: 'default' });
  });
});

describe('resolveRequestedScope with the fallback expansion', () => {
  test('bare (no source_id param) → federated set', () => {
    expect(resolveRequestedScope(bareLocalCtx(), undefined)).toEqual({ sourceIds: FED_SET });
  });

  test('explicit source_id still wins (scalar, even an isolated source)', () => {
    expect(resolveRequestedScope(bareLocalCtx(), 'isolated')).toEqual({ sourceId: 'isolated' });
  });

  test('local __all__ still spans the whole brain (empty scope)', () => {
    expect(resolveRequestedScope(bareLocalCtx(), '__all__')).toEqual({});
  });
});

describe('read ops federate on the bare fallback', () => {
  test('search: bare local search reaches federated sources, not just empty default', async () => {
    const results = (await searchOp.handler(bareLocalCtx(), { query: 'zebrafish' })) as any[];
    const sources = new Set(results.map(r => r.source_id));
    expect(sources.has('fed-a')).toBe(true);
    expect(sources.has('fed-b')).toBe(true);
    expect(sources.has('isolated')).toBe(false); // isolated stays out of default search
  });

  test('search: pre-fix ctx shape (no tier fields) still scopes to default only', async () => {
    const ctx = bareLocalCtx({ sourceTier: undefined, federatedReadSourceIds: undefined });
    const results = (await searchOp.handler(ctx, { query: 'zebrafish' })) as any[];
    expect(results).toHaveLength(0);
  });

  test('list_pages: bare local list spans the federated set', async () => {
    const pages = (await listPagesOp.handler(bareLocalCtx(), {})) as any[];
    const slugs = pages.map(p => p.slug).sort();
    expect(slugs).toEqual(['notes/alpha', 'notes/beta']);
  });

  test('get_page: a federated-source page resolves bare; an isolated one does not', async () => {
    const page = (await getPageOp.handler(bareLocalCtx(), { slug: 'notes/alpha' })) as any;
    expect(page.title).toBe('notes/alpha');
    await expect(getPageOp.handler(bareLocalCtx(), { slug: 'notes/hidden' })).rejects.toThrow();
  });

  test('get_tags: bare local read reaches a federated source page', async () => {
    const tags = (await getTagsOp.handler(bareLocalCtx(), { slug: 'notes/alpha' })) as any;
    expect(tags.tags ?? tags).toContain('alpha-tag');
  });
});

describe('link reads — #2200 scalar-vs-array shape change', () => {
  test('linkReadScopeOpts passes the federated set through unchanged', () => {
    expect(linkReadScopeOpts(bareLocalCtx())).toEqual({ sourceIds: FED_SET });
  });

  test('bare get_links/get_backlinks scope ALL endpoints to the federated set', async () => {
    // Link fed-b/notes/beta -> fed-a/notes/alpha. With the array scope the
    // engine's all-endpoint branch applies (pre-fix bare local used the
    // scalar branch, which scoped only the near endpoint). Both endpoints
    // here are federated, so the link is visible bare in both directions.
    const [from] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'notes/beta' AND source_id = 'fed-b'`,
    );
    const [to] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'notes/alpha' AND source_id = 'fed-a'`,
    );
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id) VALUES ($1, $2)`,
      [from.id, to.id],
    );
    const links = (await getLinksOp.handler(bareLocalCtx(), { slug: 'notes/beta' })) as any;
    const linkRows = links.links ?? links;
    expect(linkRows.length).toBeGreaterThan(0);
    const backlinks = (await getBacklinksOp.handler(bareLocalCtx(), { slug: 'notes/alpha' })) as any;
    const backRows = backlinks.backlinks ?? backlinks;
    expect(backRows.length).toBeGreaterThan(0);
  });
});

describe('code-intel scope collapse', () => {
  test('bare trusted-local fallback set → allSources (same as a local __all__)', () => {
    const scope = resolveCodeIntelScope(bareLocalCtx(), undefined);
    expect(scope.allSources).toBe(true);
    expect(scope.sourceId).toBeUndefined();
  });

  test('remote multi-source grant still rejects (never silently widened)', () => {
    const ctx = bareLocalCtx({
      remote: true,
      sourceTier: undefined,
      federatedReadSourceIds: undefined,
      auth: { token: 't', clientId: 'c', scopes: [], allowedSources: ['a', 'b'] },
    });
    expect(() => resolveCodeIntelScope(ctx, undefined)).toThrow(/single source/);
  });
});

describe('writes stay single-source', () => {
  test('a bare write on the fallback ctx lands in ctx.sourceId, never fans out', async () => {
    await putPageOp.handler(bareLocalCtx(), {
      slug: 'agent/log-1', type: 'note', title: 'log', content: 'bare write',
    });
    const rows = await engine.executeRaw<{ source_id: string }>(
      `SELECT source_id FROM pages WHERE slug = 'agent/log-1'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].source_id).toBe('default');
  });
});

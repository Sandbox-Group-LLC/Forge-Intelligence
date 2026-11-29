import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #671: PATCH /api/brand-settings/:brandProfileId must refuse
// credential-less and non-owner writes, and keep owner writes working.
// server.js boots the DB pool + listener on import, so (like the rest of this
// suite) we test the extracted handler and the real auth middleware directly,
// with the pool and Clerk JWT verification mocked. The companion
// brand-settings-wiring.test.js proves server.js registers the route with
// requireAuth + this handler.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { jwtVerify } from 'jose';
import { requireAuth, verifyBrandAccess, SUPER_ADMIN_IDS } from '../src/server/auth.js';
import { patchBrandSettings } from '../src/server/brand-settings.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND = '11111111-2222-3333-4444-555555555555';

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

beforeEach(() => {
  pool.query.mockReset();
  jwtVerify.mockReset();
});

describe('requireAuth — the middleware now fronting the PATCH', () => {
  it('401s a credential-less request before the handler can run', async () => {
    const req = { headers: {}, query: {} };
    const res = fakeRes();
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Unauthorized' });
    expect(next).not.toHaveBeenCalled();
  });

  it('401s an invalid Bearer token', async () => {
    jwtVerify.mockRejectedValueOnce(new Error('signature mismatch'));
    const req = { headers: { authorization: 'Bearer ***' }, query: {} };
    const res = fakeRes();
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid token' });
    expect(next).not.toHaveBeenCalled();
  });

  it('attaches userId from a valid Clerk JWT and continues', async () => {
    jwtVerify.mockResolvedValueOnce({ payload: { sub: 'user_owner' } });
    const req = { headers: { authorization: 'Bearer ***' }, query: {} };
    const res = fakeRes();
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.userId).toBe('user_owner');
    expect(res.statusCode).toBeNull();
  });
});

describe('verifyBrandAccess — the ownership gate', () => {
  it('true for the owning Clerk user', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: BRAND }] });
    expect(await verifyBrandAccess(BRAND, 'user_owner')).toBe(true);
    expect(pool.query).toHaveBeenCalledWith(
      'SELECT id FROM brand_profiles WHERE id = $1 AND clerk_user_id = $2',
      [BRAND, 'user_owner']
    );
  });

  it('false for a signed-in non-owner', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await verifyBrandAccess(BRAND, 'user_stranger')).toBe(false);
  });

  it('true for a super admin without a DB lookup', async () => {
    expect(await verifyBrandAccess(BRAND, SUPER_ADMIN_IDS[0])).toBe(true);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('false when userId or brandProfileId is missing', async () => {
    expect(await verifyBrandAccess(BRAND, undefined)).toBe(false);
    expect(await verifyBrandAccess(null, 'user_owner')).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('patchBrandSettings — the gated write handler', () => {
  // Mock the two queries the handler chain can issue: the ownership SELECT
  // (verifyBrandAccess) and the UPDATE. Anything else is a test failure.
  function mockDb({ owner }) {
    pool.query.mockImplementation(async (sql, vals) => {
      if (sql.startsWith('SELECT id FROM brand_profiles')) {
        return { rows: owner ? [{ id: vals[0] }] : [] };
      }
      if (sql.startsWith('UPDATE brand_profiles')) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  async function runPatch({ userId, body = {}, owner = true }) {
    mockDb({ owner });
    const req = { params: { brandProfileId: BRAND }, body, userId };
    const res = fakeRes();
    await patchBrandSettings(req, res);
    const update = pool.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE brand_profiles'));
    return { res, update };
  }

  it('refuses an anonymous request (no userId): 403, no write', async () => {
    const { res, update } = await runPatch({ userId: undefined, body: { brandName: 'Poisoned' } });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(update).toBeUndefined();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('refuses a signed-in non-owner: 403, no write', async () => {
    const { res, update } = await runPatch({
      userId: 'user_stranger',
      owner: false,
      body: { settings: { factualGround: { whatWeDo: 'something else entirely' } } },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(update).toBeUndefined();
    // Only the ownership SELECT ran — never the UPDATE.
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/^SELECT id FROM brand_profiles/);
  });

  it('owner write succeeds, preserving merge + factualGround stamp + version bump', async () => {
    const body = {
      brandName: 'Renamed Brand',
      articleBaseUrl: 'https://example.com/articles',
      articleUrlSuffix: '-guide',
      logoUrl: 'https://example.com/logo.png',
      settings: {
        scrapeUrlOverride: 'https://origin.example.com',
        factualGround: { whatWeDo: 'We build the thing.' },
      },
    };
    const { res, update } = await runPatch({ userId: 'user_owner', body });
    expect(res.statusCode).toBeNull();
    expect(res.body).toEqual({ success: true });
    expect(update).toBeDefined();
    const [sql, vals] = update;
    expect(sql).toContain('brand_name = $1');
    expect(sql).toContain('article_base_url = $2');
    expect(sql).toContain('article_url_suffix = $3');
    expect(sql).toContain('logo_url = $4');
    expect(sql).toContain(`settings = COALESCE(settings, '{}'::jsonb) || $5::jsonb`);
    expect(sql).toContain('version = COALESCE(version, 1) + 1');
    expect(sql).toContain('updated_at = NOW()');
    expect(sql).toContain('WHERE id = $6');
    expect(vals[0]).toBe('Renamed Brand');
    expect(vals[1]).toBe('https://example.com/articles');
    expect(vals[2]).toBe('-guide');
    expect(vals[3]).toBe('https://example.com/logo.png');
    expect(vals[5]).toBe(BRAND);
    const merged = JSON.parse(vals[4]);
    expect(merged.scrapeUrlOverride).toBe('https://origin.example.com');
    expect(merged.factualGround.whatWeDo).toBe('We build the thing.');
    expect(merged.factualGround._updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('super admin writes without an ownership row', async () => {
    const { res, update } = await runPatch({
      userId: SUPER_ADMIN_IDS[0],
      owner: false,
      body: { brandName: 'Admin Edit' },
    });
    expect(res.body).toEqual({ success: true });
    expect(update).toBeDefined();
    // Super admin short-circuits the SELECT — only the UPDATE ran.
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('no version bump when settings carry no factualGround', async () => {
    const { res, update } = await runPatch({
      userId: 'user_owner',
      body: { settings: { scrapeUrlOverride: 'https://x.example.com' } },
    });
    expect(res.body).toEqual({ success: true });
    expect(update[0]).not.toContain('version =');
    expect(update[0]).toContain(`settings = COALESCE(settings, '{}'::jsonb) || $1::jsonb`);
  });

  it('empty body still 400s for the owner (validation preserved)', async () => {
    const { res, update } = await runPatch({ userId: 'user_owner', body: {} });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Nothing to update' });
    expect(update).toBeUndefined();
  });

  it('single-field update builds only that column', async () => {
    const { res, update } = await runPatch({ userId: 'user_owner', body: { brandName: 'Just A Rename' } });
    expect(res.body).toEqual({ success: true });
    expect(update[0]).toBe('UPDATE brand_profiles SET brand_name = $1, updated_at = NOW() WHERE id = $2');
    expect(update[1]).toEqual(['Just A Rename', BRAND]);
  });

  it('ownership guard runs before any write in the handler source', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'server', 'brand-settings.js'), 'utf8');
    const guardIdx = src.indexOf('verifyBrandAccess(brandProfileId, req.userId)');
    const writeIdx = src.indexOf('UPDATE brand_profiles');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(guardIdx);
  });
});

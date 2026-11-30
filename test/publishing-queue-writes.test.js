import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #674: the publishing-queue writes must refuse credential-less and
// non-owner callers. The two PATCHes carry only a row id → resolve the row's
// brand (404 missing) then verifyBrandAccess (403 non-owner). backfill-queue is
// platform-wide (every active brand, no client caller) → super-admin only.
// Mocked pool + Clerk JWT, same style as brand-settings.test.js.
// publishing-queue-wiring.test.js proves the registrations carry requireAuth.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { jwtVerify } from 'jose';
import { requireAuth, SUPER_ADMIN_IDS } from '../src/server/auth.js';
import { patchQueueTitle, patchQueueItem, backfillQueue } from '../src/server/publishing-queue-writes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND = '11111111-2222-3333-4444-555555555555';
const ITEM_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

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

describe('requireAuth — the middleware now fronting the queue writes', () => {
  it('401s a credential-less request before the handler can run', async () => {
    const req = { headers: {}, query: {} };
    const res = fakeRes();
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});

// Shared mock for the two row-id PATCHes: resolution SELECT, ownership SELECT,
// UPDATE. Anything else is a test failure.
function mockQueueDb({ exists, owner }) {
  pool.query.mockImplementation(async (sql, vals) => {
    if (sql.startsWith('SELECT brand_profile_id FROM publishing_queue')) {
      return { rows: exists ? [{ brand_profile_id: BRAND }] : [] };
    }
    if (sql.startsWith('SELECT id FROM brand_profiles')) {
      return { rows: owner ? [{ id: vals[0] }] : [] };
    }
    if (sql.startsWith('UPDATE publishing_queue')) return { rows: [], rowCount: 1 };
    throw new Error(`unexpected query: ${sql}`);
  });
}

describe('patchQueueTitle — resolve the row brand, then gate', () => {
  async function run({ userId, exists = true, owner = true, body = { title: 'New Title' } }) {
    mockQueueDb({ exists, owner });
    const req = { params: { id: ITEM_ID }, body, userId };
    const res = fakeRes();
    await patchQueueTitle(req, res);
    const update = pool.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE publishing_queue'));
    return { res, update };
  }

  it('404s a missing queue item, no update', async () => {
    const { res, update } = await run({ userId: 'user_owner', exists: false });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Queue item not found' });
    expect(update).toBeUndefined();
  });

  it('refuses an anonymous request (no userId): 403, no update', async () => {
    const { res, update } = await run({ userId: undefined });
    expect(res.statusCode).toBe(403);
    expect(update).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('refuses a signed-in non-owner: 403, no update', async () => {
    const { res, update } = await run({ userId: 'user_stranger', owner: false });
    expect(res.statusCode).toBe(403);
    expect(update).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('owner title edit succeeds and trims the title', async () => {
    const { res, update } = await run({ userId: 'user_owner', body: { title: '  Spaced Title  ' } });
    expect(res.statusCode).toBeNull();
    expect(res.body).toEqual({ success: true });
    expect(update[0]).toBe('UPDATE publishing_queue SET title = $1, updated_at = NOW() WHERE id = $2');
    expect(update[1]).toEqual(['Spaced Title', ITEM_ID]);
  });

  it('owner with a blank title still 400s after the ownership gate', async () => {
    const { res, update } = await run({ userId: 'user_owner', body: { title: '   ' } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'title required' });
    expect(update).toBeUndefined();
  });

  it('super admin edits without an ownership row', async () => {
    const { res, update } = await run({ userId: SUPER_ADMIN_IDS[0], owner: false });
    expect(res.body).toEqual({ success: true });
    expect(update).toBeDefined();
  });
});

describe('patchQueueItem — resolve the row brand, then gate', () => {
  async function run({ userId, exists = true, owner = true, body = {} }) {
    mockQueueDb({ exists, owner });
    const req = { params: { itemId: ITEM_ID }, body, userId };
    const res = fakeRes();
    await patchQueueItem(req, res);
    const update = pool.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE publishing_queue'));
    return { res, update };
  }

  it('404s a missing queue item, no update', async () => {
    const { res, update } = await run({ userId: 'user_owner', exists: false, body: { status: 'staged' } });
    expect(res.statusCode).toBe(404);
    expect(update).toBeUndefined();
  });

  it('refuses an anonymous request (no userId): 403, no update', async () => {
    const { res, update } = await run({ userId: undefined, body: { status: 'staged' } });
    expect(res.statusCode).toBe(403);
    expect(update).toBeUndefined();
  });

  it('refuses a signed-in non-owner: 403, no update', async () => {
    const { res, update } = await run({ userId: 'user_stranger', owner: false, body: { channels: ['x'] } });
    expect(res.statusCode).toBe(403);
    expect(update).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('owner update preserves field order and the publish_results merge', async () => {
    const body = { channels: ['linkedin', 'x'], scheduledAt: '2026-12-01T10:00:00Z', status: 'scheduled', publishResults: { linkedin: { status: 'published' } } };
    const { res, update } = await run({ userId: 'user_owner', body });
    expect(res.body).toEqual({ success: true });
    const [sql, vals] = update;
    expect(sql).toContain('channels = $1');
    expect(sql).toContain('scheduled_at = $2');
    expect(sql).toContain('status = $3');
    expect(sql).toContain(`publish_results = COALESCE(publish_results, '{}'::jsonb) || $4::jsonb`);
    expect(sql).toContain('updated_at = NOW()');
    expect(sql).toContain('WHERE id = $5');
    expect(JSON.parse(vals[0])).toEqual(['linkedin', 'x']);
    expect(vals[1]).toBe('2026-12-01T10:00:00Z');
    expect(vals[2]).toBe('scheduled');
    expect(JSON.parse(vals[3]).linkedin.status).toBe('published');
    expect(vals[4]).toBe(ITEM_ID);
  });

  it('falsy scheduledAt becomes null', async () => {
    const { update } = await run({ userId: 'user_owner', body: { scheduledAt: '' } });
    expect(update[1][0]).toBeNull();
  });

  it('empty body still touches updated_at for the owner (behavior preserved)', async () => {
    const { res, update } = await run({ userId: 'user_owner', body: {} });
    expect(res.body).toEqual({ success: true });
    expect(update[0]).toBe('UPDATE publishing_queue SET updated_at = NOW() WHERE id = $1');
    expect(update[1]).toEqual([ITEM_ID]);
  });

  it('super admin updates without an ownership row', async () => {
    const { res, update } = await run({ userId: SUPER_ADMIN_IDS[0], owner: false, body: { status: 'archived' } });
    expect(res.body).toEqual({ success: true });
    expect(update).toBeDefined();
  });
});

describe('backfillQueue — platform-wide sweep, super-admin only', () => {
  function mockBackfillDb({ brands = [{ id: BRAND }], tableExists = true, approved = [{ id: 'art1', title: 'Approved Article' }] } = {}) {
    pool.query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT id FROM brand_profiles WHERE is_active')) return { rows: brands };
      if (sql.startsWith('SELECT 1 FROM information_schema.tables')) return { rows: tableExists ? [{ '?column?': 1 }] : [] };
      if (sql.startsWith('SELECT id, title FROM generated_content_')) return { rows: approved };
      if (sql.startsWith('INSERT INTO publishing_queue')) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  async function run({ userId, apiKeyAuth, db }) {
    mockBackfillDb(db);
    const req = { userId, apiKeyAuth, body: {} };
    const res = fakeRes();
    await backfillQueue(req, res);
    return { res };
  }

  it('403s a signed-in non-admin before any query', async () => {
    const { res } = await run({ userId: 'user_stranger' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Forbidden' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('403s an anonymous handler call (no userId)', async () => {
    const { res } = await run({ userId: undefined });
    expect(res.statusCode).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('403s an API-key caller (apiKeyAuth set, no userId)', async () => {
    const { res } = await run({ userId: undefined, apiKeyAuth: { keyId: 'k1', brandIds: [BRAND], scopes: [] } });
    expect(res.statusCode).toBe(403);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('super admin runs the sweep and stages approved articles', async () => {
    const { res } = await run({ userId: SUPER_ADMIN_IDS[0] });
    expect(res.statusCode).toBeNull();
    expect(res.body).toEqual({ success: true, staged: 1 });
    const insert = pool.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO publishing_queue'));
    expect(insert[1]).toEqual([BRAND, 'art1', 'Approved Article']);
  });

  it('super admin with no active brands stages nothing', async () => {
    const { res } = await run({ userId: SUPER_ADMIN_IDS[0], db: { brands: [] } });
    expect(res.body).toEqual({ success: true, staged: 0 });
  });

  it('super admin skips brands whose content table is missing', async () => {
    const { res } = await run({ userId: SUPER_ADMIN_IDS[0], db: { tableExists: false } });
    expect(res.body).toEqual({ success: true, staged: 0 });
    expect(pool.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO publishing_queue'))).toBeUndefined();
  });
});

describe('publishing-queue-writes source — guards precede writes', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'server', 'publishing-queue-writes.js'), 'utf8');
  it('checks ownership before each queue UPDATE', () => {
    const guardIdx = src.indexOf('verifyBrandAccess');
    const firstUpdate = src.indexOf('UPDATE publishing_queue');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(firstUpdate).toBeGreaterThan(guardIdx);
  });
  it('checks SUPER_ADMIN_IDS before the backfill sweep', () => {
    const adminIdx = src.indexOf('SUPER_ADMIN_IDS.includes(req.userId)');
    const sweepIdx = src.indexOf('SELECT id FROM brand_profiles WHERE is_active');
    expect(adminIdx).toBeGreaterThan(-1);
    expect(sweepIdx).toBeGreaterThan(adminIdx);
  });
});

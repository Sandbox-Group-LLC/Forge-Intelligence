import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #674: POST /api/reviewers and DELETE /api/reviewers/:id must refuse
// credential-less and non-owner writes, 404 a missing reviewer row on DELETE,
// and keep owner writes working. server.js boots the DB pool + listener on
// import, so (like brand-settings.test.js) we test the extracted handlers and
// the real auth middleware directly, with the pool and Clerk JWT verification
// mocked. The companion reviewers-wiring.test.js proves server.js registers
// both routes with requireAuth + these handlers.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { jwtVerify } from 'jose';
import { requireAuth, verifyBrandAccess, SUPER_ADMIN_IDS } from '../src/server/auth.js';
import { postReviewer, deleteReviewer } from '../src/server/reviewers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND = '11111111-2222-3333-4444-555555555555';
const REVIEWER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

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

describe('requireAuth — the middleware now fronting both reviewer writes', () => {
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
  });
});

describe('postReviewer — the gated insert', () => {
  function mockDb({ owner }) {
    pool.query.mockImplementation(async (sql, vals) => {
      if (sql.startsWith('SELECT id FROM brand_profiles')) {
        return { rows: owner ? [{ id: vals[0] }] : [] };
      }
      if (sql.startsWith('INSERT INTO reviewers')) {
        return { rows: [{ id: REVIEWER_ID, brand_profile_id: vals[0], name: vals[1], email: vals[2], title: vals[3] }], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  async function runPost({ userId, body, owner = true }) {
    mockDb({ owner });
    const req = { body, userId };
    const res = fakeRes();
    await postReviewer(req, res);
    const insert = pool.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO reviewers'));
    return { res, insert };
  }

  const validBody = { brandProfileId: BRAND, name: 'Ada Reviewer', email: 'ada@example.com', title: 'Editor' };

  it('refuses an anonymous request (no userId): 403, no insert', async () => {
    const { res, insert } = await runPost({ userId: undefined, body: validBody });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(insert).toBeUndefined();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('refuses a signed-in non-owner: 403, no insert', async () => {
    const { res, insert } = await runPost({ userId: 'user_stranger', owner: false, body: validBody });
    expect(res.statusCode).toBe(403);
    expect(insert).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/^SELECT id FROM brand_profiles/);
  });

  it('owner insert succeeds and returns the reviewer', async () => {
    const { res, insert } = await runPost({ userId: 'user_owner', body: validBody });
    expect(res.statusCode).toBeNull();
    expect(res.body.success).toBe(true);
    expect(res.body.reviewer.id).toBe(REVIEWER_ID);
    expect(insert[1]).toEqual([BRAND, 'Ada Reviewer', 'ada@example.com', 'Editor']);
  });

  it('super admin inserts without an ownership row', async () => {
    const { res, insert } = await runPost({ userId: SUPER_ADMIN_IDS[0], owner: false, body: validBody });
    expect(res.body.success).toBe(true);
    expect(insert).toBeDefined();
    expect(pool.query).toHaveBeenCalledTimes(1); // only the INSERT — ownership short-circuits
  });

  it('missing required fields still 400s before any ownership lookup', async () => {
    const { res, insert } = await runPost({ userId: 'user_owner', body: { brandProfileId: BRAND } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'brandProfileId, name, email required' });
    expect(insert).toBeUndefined();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('defaults title to empty string when omitted', async () => {
    const { res, insert } = await runPost({ userId: 'user_owner', body: { brandProfileId: BRAND, name: 'No Title', email: 'nt@example.com' } });
    expect(res.body.success).toBe(true);
    expect(insert[1][3]).toBe('');
  });

  // The ownership lookup is a database call. Since #678 verifyBrandAccess itself
  // fails closed (logs one line + returns false), so a DB error answers the
  // non-owner 403 here — never a rejection that Express 4 drops and Node 22
  // turns into a process exit.
  it('answers 403 (fail closed) when the ownership lookup itself fails, instead of rejecting', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection terminated'));
    const req = { body: validBody, userId: 'user_owner' };
    const res = fakeRes();
    await postReviewer(req, res); // must resolve, never reject (the 403 path returns res)
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(pool.query).toHaveBeenCalledTimes(1); // the failed lookup only; no INSERT attempted
  });
});

describe('deleteReviewer — resolve the row brand, then gate', () => {
  function mockDb({ exists, owner }) {
    pool.query.mockImplementation(async (sql, vals) => {
      if (sql.startsWith('SELECT brand_profile_id FROM reviewers')) {
        return { rows: exists ? [{ brand_profile_id: BRAND }] : [] };
      }
      if (sql.startsWith('SELECT id FROM brand_profiles')) {
        return { rows: owner ? [{ id: vals[0] }] : [] };
      }
      if (sql.startsWith('DELETE FROM reviewers')) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  async function runDelete({ userId, exists = true, owner = true }) {
    mockDb({ exists, owner });
    const req = { params: { id: REVIEWER_ID }, userId };
    const res = fakeRes();
    await deleteReviewer(req, res);
    const del = pool.query.mock.calls.find(([sql]) => sql.startsWith('DELETE FROM reviewers'));
    return { res, del };
  }

  it('404s a missing reviewer row, no delete', async () => {
    const { res, del } = await runDelete({ userId: 'user_owner', exists: false });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Reviewer not found' });
    expect(del).toBeUndefined();
  });

  it('refuses an anonymous request (no userId): 403, no delete', async () => {
    const { res, del } = await runDelete({ userId: undefined });
    expect(res.statusCode).toBe(403);
    expect(del).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(1); // only the row-resolution SELECT
  });

  it('refuses a signed-in non-owner: 403, no delete', async () => {
    const { res, del } = await runDelete({ userId: 'user_stranger', owner: false });
    expect(res.statusCode).toBe(403);
    expect(del).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(2); // resolution + ownership SELECTs, never DELETE
  });

  it('owner delete succeeds', async () => {
    const { res, del } = await runDelete({ userId: 'user_owner' });
    expect(res.statusCode).toBeNull();
    expect(res.body).toEqual({ success: true });
    expect(del[1]).toEqual([REVIEWER_ID]);
  });

  it('super admin deletes without an ownership row', async () => {
    const { res, del } = await runDelete({ userId: SUPER_ADMIN_IDS[0], owner: false });
    expect(res.body).toEqual({ success: true });
    expect(del).toBeDefined();
  });
});

describe('reviewers handler source — guard precedes write', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'server', 'reviewers.js'), 'utf8');
  it('checks ownership before the INSERT and before the DELETE', () => {
    const guardIdx = src.indexOf('verifyBrandAccess');
    const insertIdx = src.indexOf('INSERT INTO reviewers');
    const deleteIdx = src.indexOf('DELETE FROM reviewers');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(insertIdx).toBeGreaterThan(guardIdx);
    expect(deleteIdx).toBeGreaterThan(guardIdx);
  });
});

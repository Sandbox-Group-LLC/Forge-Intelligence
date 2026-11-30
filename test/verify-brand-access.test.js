import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Issue #678: verifyBrandAccess awaits pool.query with no try/catch. The server
// is Express 4 on Node 22 with no process-level rejection handler, so a database
// error inside the ownership lookup escapes the route handler and ends the
// process. The helper must fail closed: log one error line and resolve false,
// so the route answers its normal non-owner response (403 on most) and the next
// request succeeds. These tests pin both halves: the failure path and the
// unchanged early-return / success behavior.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { verifyBrandAccess, SUPER_ADMIN_IDS } from '../src/server/auth.js';

const BRAND = '11111111-2222-3333-4444-555555555555';
const DB_ERROR = new Error('connection terminated unexpectedly');

let errSpy;
beforeEach(() => {
  pool.query.mockReset();
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  errSpy.mockRestore();
});

describe('verifyBrandAccess — database failure fails closed (#678)', () => {
  it('resolves false when the ownership lookup rejects (never throws)', async () => {
    pool.query.mockRejectedValueOnce(DB_ERROR);
    await expect(verifyBrandAccess(BRAND, 'user_stranger')).resolves.toBe(false);
  });

  it('logs exactly one error line carrying the brand id and the error message', async () => {
    pool.query.mockRejectedValueOnce(DB_ERROR);
    await verifyBrandAccess(BRAND, 'user_stranger');
    expect(errSpy).toHaveBeenCalledTimes(1);
    const line = errSpy.mock.calls[0].join(' ');
    expect(line).toContain('[AUTH] verifyBrandAccess lookup failed');
    expect(line).toContain(BRAND);
    expect(line).toContain('connection terminated unexpectedly');
  });

  it('leaves no unhandledRejection behind when the lookup rejects', async () => {
    pool.query.mockRejectedValueOnce(DB_ERROR);
    const seen = [];
    const onRejection = (reason) => seen.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      await verifyBrandAccess(BRAND, 'user_stranger');
      await new Promise((r) => setTimeout(r, 25));
    } finally {
      process.removeListener('unhandledRejection', onRejection);
    }
    expect(seen).toHaveLength(0);
  });

  it('the next request succeeds after a failed lookup (process stays up)', async () => {
    pool.query.mockRejectedValueOnce(DB_ERROR);
    expect(await verifyBrandAccess(BRAND, 'user_stranger')).toBe(false);
    pool.query.mockResolvedValueOnce({ rows: [{ id: BRAND }] });
    expect(await verifyBrandAccess(BRAND, 'user_owner')).toBe(true);
  });
});

describe('verifyBrandAccess — existing behavior unchanged', () => {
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

  it('true for a super admin without any DB call', async () => {
    expect(await verifyBrandAccess(BRAND, SUPER_ADMIN_IDS[0])).toBe(true);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('false when brandProfileId or userId is missing, without a DB call', async () => {
    expect(await verifyBrandAccess(undefined, 'user_owner')).toBe(false);
    expect(await verifyBrandAccess(BRAND, undefined)).toBe(false);
    expect(await verifyBrandAccess(null, null)).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('the early returns log nothing', async () => {
    expect(await verifyBrandAccess(BRAND, SUPER_ADMIN_IDS[0])).toBe(true);
    expect(await verifyBrandAccess(null, 'user_owner')).toBe(false);
    expect(errSpy).not.toHaveBeenCalled();
  });
});

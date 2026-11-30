import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #675 part 2: GET /api/brand-settings/:brandProfileId is requireAuth but
// has NO ownership check — any signed-in user can read any brand's settings by
// id (brand ids are public). Its PATCH twin got verifyBrandAccess in #672; the
// GET must carry the same guard. Handler extracted to src/server/brand-settings.js
// (getBrandSettings) so it is testable without booting server.js. The ownership
// lookup is INSIDE the try: on Express 4 + Node 22 an awaited call escaping an
// async handler ends the process; a failure must answer 500.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { jwtVerify } from 'jose';
import { requireAuth, verifyBrandAccess, SUPER_ADMIN_IDS } from '../src/server/auth.js';
import { getBrandSettings } from '../src/server/brand-settings.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND = '11111111-2222-3333-4444-555555555555';
const ROW = {
  id: BRAND, brand_name: 'Test Brand', brand_url: 'https://test.example',
  article_base_url: null, article_url_suffix: null, logo_url: null,
  settings: { factualGround: { author: 'Ada' } },
  created_at: '2026-01-01', updated_at: '2026-01-02',
};

function fakeRes() {
  return {
    statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

beforeEach(() => { pool.query.mockReset(); jwtVerify.mockReset(); });

describe('requireAuth — fronts the GET registration', () => {
  it('401s a credential-less request before the handler runs', async () => {
    const req = { headers: {}, query: {} };
    const res = fakeRes();
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('getBrandSettings — the ownership-gated read', () => {
  function mockDb({ owner, exists = true }) {
    pool.query.mockImplementation(async (sql, vals) => {
      if (sql.startsWith('SELECT id FROM brand_profiles')) {
        return { rows: owner ? [{ id: vals[0] }] : [] };
      }
      if (sql.startsWith('SELECT id, brand_name')) {
        return { rows: exists ? [ROW] : [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  async function run({ userId, owner = true, exists = true }) {
    mockDb({ owner, exists });
    const req = { params: { brandProfileId: BRAND }, userId };
    const res = fakeRes();
    await getBrandSettings(req, res);
    return res;
  }

  it('refuses an anonymous request (no userId): 403, no settings read', async () => {
    const res = await run({ userId: undefined });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('refuses a signed-in non-owner: 403, no settings read', async () => {
    const res = await run({ userId: 'user_stranger', owner: false });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    // only the ownership SELECT ran; the settings SELECT never did
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/^SELECT id FROM brand_profiles/);
  });

  it('owner reads the settings', async () => {
    const res = await run({ userId: 'user_owner' });
    expect(res.statusCode).toBeNull();
    expect(res.body.success).toBe(true);
    expect(res.body.settings).toEqual(ROW);
  });

  it('super admin reads without an ownership row', async () => {
    const res = await run({ userId: SUPER_ADMIN_IDS[0], owner: false });
    expect(res.body.success).toBe(true);
    expect(res.body.settings).toEqual(ROW);
    // ownership short-circuits: only the settings SELECT ran
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/^SELECT id, brand_name/);
  });

  it('404s a missing brand for the owner', async () => {
    const res = await run({ userId: 'user_owner', exists: false });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Brand not found' });
  });

  // The ownership lookup is a database call inside the try. Since #678
  // verifyBrandAccess fails closed itself (logs one line + returns false), so a
  // DB error answers the non-owner 403 — never a rejection that kills the process.
  it('answers 403 (fail closed) when the ownership lookup fails, instead of rejecting', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection terminated'));
    const req = { params: { brandProfileId: BRAND }, userId: 'user_owner' };
    const res = fakeRes();
    await getBrandSettings(req, res); // must resolve, never reject (the 403 path returns res)
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
  });
});

describe('brand-settings GET wiring (issue #675)', () => {
  const serverSrc = readFileSync(join(__dirname, '..', 'server.js'), 'utf8');
  it('registers the GET with requireAuth and the gated handler', () => {
    expect(serverSrc).toMatch(
      /app\.get\('\/api\/brand-settings\/:brandProfileId',\s*requireAuth,\s*getBrandSettings\)/
    );
  });
  it('imports getBrandSettings from src/server/brand-settings.js', () => {
    expect(serverSrc).toMatch(
      /import\s*\{[^}]*getBrandSettings[^}]*\}\s*from\s*'\.\/src\/server\/brand-settings\.js'/
    );
  });
});
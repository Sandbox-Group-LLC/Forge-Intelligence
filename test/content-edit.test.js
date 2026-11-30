import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #674: PATCH /api/content/:brandSafeId/:contentId must validate the
// brandSafeId path segment against a strict pattern, resolve it to a real brand
// (404 if missing), refuse credential-less / non-owner writes (403), and keep
// owner edits working — with the table name derived from the RESOLVED brand row,
// never the raw path segment. Mocked pool + Clerk JWT, same style as
// brand-settings.test.js. content-edit-wiring.test.js proves the registration
// carries requireAuth + this handler.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { jwtVerify } from 'jose';
import { requireAuth, SUPER_ADMIN_IDS } from '../src/server/auth.js';
import { patchContent } from '../src/server/content-edit.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND = '11111111-2222-3333-4444-555555555555';
const SAFE = BRAND.replace(/-/g, '_');
const CONTENT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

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

describe('requireAuth — the middleware now fronting the content PATCH', () => {
  it('401s a credential-less request before the handler can run', async () => {
    const req = { headers: {}, query: {} };
    const res = fakeRes();
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('patchContent — the gated, brand-resolving article edit', () => {
  // The handler chain can issue: the brand-resolution SELECT (exact, no owner
  // clause), the ownership SELECT (verifyBrandAccess, with clerk_user_id), and
  // the UPDATE. Anything else is a test failure.
  function mockDb({ brandExists, owner }) {
    pool.query.mockImplementation(async (sql, vals) => {
      if (sql === 'SELECT id FROM brand_profiles WHERE id = $1') {
        return { rows: brandExists ? [{ id: BRAND }] : [] };
      }
      if (sql.startsWith('SELECT id FROM brand_profiles')) {
        return { rows: owner ? [{ id: vals[0] }] : [] };
      }
      if (sql.startsWith('UPDATE generated_content_')) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  async function runPatch({ userId, brandSafeId = SAFE, contentId = CONTENT_ID, body = {}, brandExists = true, owner = true }) {
    mockDb({ brandExists, owner });
    const req = { params: { brandSafeId, contentId }, body, userId };
    const res = fakeRes();
    await patchContent(req, res);
    const update = pool.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE generated_content_'));
    return { res, update };
  }

  it('400s a brandSafeId that is not a strict UUID-with-underscores, before any SQL', async () => {
    for (const bad of ['not-a-uuid', 'x; DROP TABLE reviewers;--', '../../etc/passwd', '11111111-2222-3333-4444-555555555555', '123', '']) {
      pool.query.mockReset();
      const { res, update } = await runPatch({ userId: 'user_owner', brandSafeId: bad, body: { title: 'Poisoned' } });
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid brand id' });
      expect(update).toBeUndefined();
      expect(pool.query).not.toHaveBeenCalled();
    }
  });

  it('404s a well-formed brandSafeId that resolves to no brand, no update', async () => {
    const { res, update } = await runPatch({ userId: 'user_owner', brandExists: false, body: { title: 'X' } });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Brand not found' });
    expect(update).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(1); // resolution SELECT only
  });

  it('refuses an anonymous request (no userId): 403, no update', async () => {
    const { res, update } = await runPatch({ userId: undefined, body: { title: 'X' } });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
    expect(update).toBeUndefined();
  });

  it('refuses a signed-in non-owner: 403, no update', async () => {
    const { res, update } = await runPatch({ userId: 'user_stranger', owner: false, body: { article_json: { sections: [] } } });
    expect(res.statusCode).toBe(403);
    expect(update).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(2); // resolution + ownership SELECTs, never UPDATE
  });

  it('owner edit succeeds; table name comes from the resolved brand row', async () => {
    const { res, update } = await runPatch({ userId: 'user_owner', body: { title: 'New Title', article_json: { sections: [{ heading: 'H', body: 'B' }] } } });
    expect(res.statusCode).toBeNull();
    expect(res.body).toEqual({ success: true });
    expect(update).toBeDefined();
    const [sql, vals] = update;
    expect(sql.startsWith(`UPDATE generated_content_${SAFE} SET`)).toBe(true);
    expect(sql).toContain('title = $1');
    expect(sql).toContain('article_json = $2');
    expect(sql).toContain('updated_at = NOW()');
    expect(sql).toContain('WHERE id = $3');
    expect(vals[0]).toBe('New Title');
    expect(JSON.parse(vals[1]).sections[0].heading).toBe('H');
    expect(vals[2]).toBe(CONTENT_ID);
  });

  it('super admin edits without an ownership row', async () => {
    const { res, update } = await runPatch({ userId: SUPER_ADMIN_IDS[0], owner: false, body: { title: 'Admin Edit' } });
    expect(res.body).toEqual({ success: true });
    expect(update).toBeDefined();
    expect(pool.query).toHaveBeenCalledTimes(2); // resolution SELECT + UPDATE (ownership short-circuits)
  });

  it('empty body still returns success for the owner with no update (validation preserved)', async () => {
    const { res, update } = await runPatch({ userId: 'user_owner', body: {} });
    expect(res.body).toEqual({ success: true });
    expect(update).toBeUndefined();
  });

  it('title-only update builds only that column', async () => {
    const { res, update } = await runPatch({ userId: 'user_owner', body: { title: 'Just A Rename' } });
    expect(res.body).toEqual({ success: true });
    expect(update[0]).toBe(`UPDATE generated_content_${SAFE} SET title = $1, updated_at = NOW() WHERE id = $2`);
    expect(update[1]).toEqual(['Just A Rename', CONTENT_ID]);
  });

  it('article_json-only update serializes the JSON', async () => {
    const aj = { sections: [{ heading: 'Only', body: 'Body' }] };
    const { res, update } = await runPatch({ userId: 'user_owner', body: { article_json: aj } });
    expect(res.body).toEqual({ success: true });
    expect(update[0]).toBe(`UPDATE generated_content_${SAFE} SET article_json = $1, updated_at = NOW() WHERE id = $2`);
    expect(JSON.parse(update[1][0])).toEqual(aj);
    expect(update[1][1]).toBe(CONTENT_ID);
  });
});

describe('content-edit handler source — no raw path interpolation', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'server', 'content-edit.js'), 'utf8');
  // Strip comments so the header's quote of the OLD vulnerable pattern does not
  // trip the guard — we are asserting about executable code, not documentation.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  it('never builds a table name from the raw brandSafeId path segment', () => {
    expect(code).not.toContain('generated_content_${brandSafeId}');
    expect(code).toContain('generated_content_${brandRes.rows[0].id.replace');
  });
  it('validates the pattern and checks ownership before the UPDATE', () => {
    const patternIdx = src.indexOf('BRAND_SAFE_ID.test(brandSafeId)');
    const guardIdx = src.indexOf('verifyBrandAccess(brandProfileId, req.userId)');
    const writeIdx = src.indexOf('UPDATE ${tableName}');
    expect(patternIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(patternIdx);
    expect(writeIdx).toBeGreaterThan(guardIdx);
  });
});

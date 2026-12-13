import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock every external dependency the analytics router imports so the sync
// handler can be exercised without network or a live database.
vi.mock('../src/server/db.js', () => ({
  pool: { query: vi.fn(async () => ({ rows: [] })) },
}));
vi.mock('../src/server/auth.js', () => ({
  requireAuth: (req, _res, next) => next(),
  verifyBrandAccess: vi.fn(async () => false),
  clerkJWKS: {},
  isValidAdminPassword: vi.fn((supplied) => supplied === 'test-admin-secret'),
}));
vi.mock('jose', () => ({
  jwtVerify: vi.fn(async () => ({ payload: { sub: 'user_test' } })),
  createRemoteJWKSet: vi.fn(() => ({})),
}));
vi.mock('../src/server/zernio.js', () => ({
  callZernio: vi.fn(async () => ({ status: 200, ok: true, parsed: {} })),
  readZernioAnalytics: vi.fn(() => ({ state: 'ok' })),
  zernioGuard: vi.fn(() => true),
}));
vi.mock('../src/server/llm.js', () => ({
  anthropic: { messages: { create: vi.fn() } },
  claudeText: vi.fn(() => ''),
}));
vi.mock('../src/server/llm-json.js', () => ({ safeParseLLM: vi.fn(() => ({})) }));
vi.mock('../src/server/x.js', () => ({
  buildXOAuthHeader: vi.fn(() => ''),
  refreshXOAuth2Token: vi.fn(async () => ({})),
}));
vi.mock('../src/server/ghost.js', () => ({ buildGhostJWT: vi.fn(() => '') }));

const { default: router } = await import('../src/server/routes/analytics.js');
const { verifyBrandAccess } = await import('../src/server/auth.js');
const { pool } = await import('../src/server/db.js');

// Pull the POST /sync/:brandProfileId handler out of the express router stack.
const syncLayer = router.stack.find(
  (l) => l.route?.path === '/sync/:brandProfileId' && l.route?.methods?.post
);
const handler = syncLayer.route.stack[0].handle;

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    setHeader() { return this; },
  };
  return res;
}

const BRAND = '61d1f187-c00a-443c-ada2-a073afa005cd';

describe('POST /api/analytics/sync/:brandProfileId auth gate', () => {
  const savedPassword = process.env.ADMIN_RELAY_PASSWORD;

  beforeEach(() => {
    process.env.ADMIN_RELAY_PASSWORD = 'test-admin-secret';
    vi.mocked(pool.query).mockResolvedValue({ rows: [] });
    vi.mocked(verifyBrandAccess).mockResolvedValue(false);
  });
  afterEach(() => {
    if (savedPassword === undefined) delete process.env.ADMIN_RELAY_PASSWORD;
    else process.env.ADMIN_RELAY_PASSWORD = savedPassword;
  });

  it('admits the re-sync job\'s own admin-password call', async () => {
    const req = {
      params: { brandProfileId: BRAND },
      body: { adminPassword: 'test-admin-secret', channel: 'linkedin' },
      headers: {},
    };
    const res = mockRes();
    await handler(req, res);
    // Before the fix this was 403 because verifyBrandAccess ran with no userId.
    expect(res.statusCode).toBe(200);
    expect(res.body?.success).toBe(true);
    expect(verifyBrandAccess).not.toHaveBeenCalled();
  });

  it('refuses a caller with neither password nor Bearer token (401)', async () => {
    const req = {
      params: { brandProfileId: BRAND },
      body: { channel: 'linkedin' },
      headers: {},
    };
    const res = mockRes();
    await handler(req, res);
    expect(res.statusCode).toBe(401);
  });

  it('refuses an authenticated caller who does not own the brand (403)', async () => {
    vi.mocked(verifyBrandAccess).mockResolvedValue(false);
    const req = {
      params: { brandProfileId: BRAND },
      body: { channel: 'linkedin' },
      headers: { authorization: 'Bearer valid-token' },
    };
    const res = mockRes();
    await handler(req, res);
    expect(res.statusCode).toBe(403);
    expect(verifyBrandAccess).toHaveBeenCalledWith(BRAND, 'user_test');
  });
});

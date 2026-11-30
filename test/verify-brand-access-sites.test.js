import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #678 — per-site proof for every `await verifyBrandAccess(` call site
// that sits OUTSIDE its handler's try (classified by reading each handler on
// branch agent/forge-intelligence-issue-678 at 0acb260).
//
// Route-file sites: dispatch the real router with the shared pool mocked to
// reject, as a signed-in non-super-admin with a brand id. The handler must
// answer its normal non-owner response (403) and leave no unhandledRejection
// behind. Before the helper fix, the rejection escapes Express 4's sync-only
// Layer.handle_request and these tests fail (no response + a recorded
// unhandledRejection, or a thrown handler).
//
// server.js sites: server.js boots the pool + listener on import and is never
// imported by tests, so the proof is static — each site calls the shared
// helper imported from ./src/server/auth.js (whose own behavioral tests carry
// the failure path) and answers 403 on a false result.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));

import { pool } from '../src/server/db.js';
import { jwtVerify } from 'jose';
import analyticsRouter from '../src/server/routes/analytics.js';
import socialGeneratorRouter from '../src/server/routes/social-generator.js';
import quickCopyRouter from '../src/server/routes/quick-copy.js';
import precogRouter from '../src/server/routes/precog.js';
import complianceRouter from '../src/server/routes/compliance.js';
import publishingChannelsRouter from '../src/server/routes/publishing-channels.js';
import publishingQueueRouter from '../src/server/routes/publishing-queue.js';
import zernioRouter from '../src/server/routes/zernio.js';
import { patchBrandSettings } from '../src/server/brand-settings.js';
import { QUICK_COPY_FORMATS } from '../src/server/quick-copy.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRAND = '11111111-2222-3333-4444-555555555555';
const STRANGER = 'user_stranger';
const DB_ERROR = new Error('connection terminated unexpectedly');

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
    setHeader() { return this; },
    write() { return true; },
  };
}

// Register an unhandledRejection listener for the duration of the call and
// report everything it saw. The 50ms drain lets escaped handler rejections
// surface (Node reports them on the next macrotask turn).
async function withRejectionTracking(fn) {
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    await fn();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.removeListener('unhandledRejection', onRejection);
  }
  return rejections;
}

async function dispatch(router, method, url, { query = {}, body = {} } = {}) {
  const req = {
    method,
    url,
    query,
    body,
    headers: { authorization: 'Bearer test-token' },
    userId: STRANGER,
    params: {},
    ip: '127.0.0.1',
  };
  const res = fakeRes();
  const rejections = await withRejectionTracking(() => {
    router.handle(req, res, () => {});
  });
  return { res, rejections };
}

function assertFailClosed({ res, rejections }, body = { error: 'Access denied' }) {
  expect(res.statusCode).toBe(403);
  expect(res.body).toEqual(body);
  expect(rejections).toHaveLength(0);
}

beforeEach(() => {
  pool.query.mockReset();
  // Every query rejects; at each site below the ownership SELECT is the first
  // database call the handler makes.
  pool.query.mockRejectedValue(DB_ERROR);
  jwtVerify.mockReset();
  jwtVerify.mockResolvedValue({ payload: { sub: STRANGER } });
});

describe('analytics.js — ownership checks outside try', () => {
  it('POST /api/analytics/sync-gsc/:brandProfileId (line 245) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(analyticsRouter, 'POST', `/sync-gsc/${BRAND}`));
  });
  it('GET /api/analytics/webflow-seo/:brandProfileId (line 356) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(analyticsRouter, 'GET', `/webflow-seo/${BRAND}`));
  });
  it('GET /api/analytics/website-seo/:brandProfileId (line 440) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(analyticsRouter, 'GET', `/website-seo/${BRAND}`));
  });
  it('POST /api/analytics/sync/:brandProfileId (line 660) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(analyticsRouter, 'POST', `/sync/${BRAND}`));
  });
  it('GET /api/analytics/dashboard/:brandProfileId (line 1654) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(analyticsRouter, 'GET', `/dashboard/${BRAND}`));
  });
  it('GET /api/analytics/campaigns/:brandProfileId (line 1791) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(analyticsRouter, 'GET', `/campaigns/${BRAND}`));
  });
});

describe('social-generator.js — ownership checks outside try', () => {
  it('GET /api/social-generator/generate (line 73) answers 403, no unhandledRejection', async () => {
    assertFailClosed(
      await dispatch(socialGeneratorRouter, 'GET', '/generate', { query: { brandProfileId: BRAND, platform: 'x' } }),
      { success: false, error: 'Access denied' }
    );
  });
  it('GET /api/social-generator/arcs/:brandProfileId (line 317) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(socialGeneratorRouter, 'GET', `/arcs/${BRAND}`));
  });
  it('POST /api/social-generator/regenerate-arcs/:brandProfileId (line 347) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(socialGeneratorRouter, 'POST', `/regenerate-arcs/${BRAND}`));
  });
  it('GET /api/social-generator/recent/:brandProfileId (line 502) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(socialGeneratorRouter, 'GET', `/recent/${BRAND}`));
  });
});

describe('quick-copy.js — ownership checks outside try', () => {
  it('POST /api/quick-copy/generate (line 142) answers 403, no unhandledRejection', async () => {
    assertFailClosed(
      await dispatch(quickCopyRouter, 'POST', '/generate', {
        body: { brandProfileId: BRAND, format: QUICK_COPY_FORMATS[0], prompt: 'a launch note' },
      }),
      { success: false, error: 'Access denied' }
    );
  });
  it('GET /api/quick-copy/recent-prompts/:brandProfileId (line 848) answers 403, no unhandledRejection', async () => {
    assertFailClosed(
      await dispatch(quickCopyRouter, 'GET', `/recent-prompts/${BRAND}`),
      { success: false, error: 'Access denied' }
    );
  });
  it('GET /api/quick-copy/history/:brandProfileId (line 933) answers 403, no unhandledRejection', async () => {
    assertFailClosed(
      await dispatch(quickCopyRouter, 'GET', `/history/${BRAND}`),
      { success: false, error: 'Access denied' }
    );
  });
});

describe('precog.js — ownership checks outside try', () => {
  it('GET /api/precog/all/:brandProfileId (line 510) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(precogRouter, 'GET', `/all/${BRAND}`));
  });
  it('GET /api/precog/accuracy/:brandProfileId (line 541) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(precogRouter, 'GET', `/accuracy/${BRAND}`));
  });
});

describe('compliance.js — ownership check outside try', () => {
  it('GET /api/compliance/latest/:brandProfileId (line 40) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(complianceRouter, 'GET', `/latest/${BRAND}`));
  });
});

describe('publishing-channels.js — ownership check outside try', () => {
  it('GET /api/publishing/channels/:brandProfileId (line 15) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(publishingChannelsRouter, 'GET', `/channels/${BRAND}`));
  });
});

describe('publishing-queue.js — ownership check outside try', () => {
  it('GET /api/publishing/queue/:brandProfileId (line 300) answers 403, no unhandledRejection', async () => {
    assertFailClosed(await dispatch(publishingQueueRouter, 'GET', `/queue/${BRAND}`));
  });
});

describe('zernio.js — ownership check outside try', () => {
  it('POST /api/zernio/disconnect (line 51) answers 403, no unhandledRejection', async () => {
    assertFailClosed(
      await dispatch(zernioRouter, 'POST', '/disconnect', { body: { brandProfileId: BRAND, platform: 'x' } })
    );
  });
});

describe('brand-settings.js — ownership check outside try', () => {
  it('PATCH /api/brand-settings/:brandProfileId (line 46) answers 403, no unhandledRejection', async () => {
    const req = { params: { brandProfileId: BRAND }, body: { brandName: 'x' }, userId: STRANGER, headers: {} };
    const res = fakeRes();
    const rejections = await withRejectionTracking(() => patchBrandSettings(req, res));
    assertFailClosed({ res, rejections });
  });
});

describe('server.js — static proof for the sites outside try', () => {
  // server.js boots the pool + listener on import, so tests never import it.
  // The proof: it imports the ONE shared helper from ./src/server/auth.js
  // (behaviorally tested in verify-brand-access.test.js), and each site below
  // calls that helper and answers 403 when it returns false.
  const src = readFileSync(join(__dirname, '..', 'server.js'), 'utf8');

  it('imports verifyBrandAccess from the shared ./src/server/auth.js helper', () => {
    expect(src).toMatch(/import\s*\{[^}]*\bverifyBrandAccess\b[^}]*\}\s*from\s*'\.\/src\/server\/auth\.js'/);
  });

  const SITES = [
    { line: 2499, route: 'POST /api/brain/distill/:brandProfileId', reg: "app.post('/api/brain/distill/:brandProfileId'" },
    { line: 4723, route: 'GET /api/ads-generator/recent/:brandProfileId', reg: "app.get('/api/ads-generator/recent/:brandProfileId'" },
    { line: 5104, route: 'POST /api/integrations/website/:brandProfileId/config', reg: "app.post('/api/integrations/website/:brandProfileId/config'" },
    { line: 5133, route: 'POST /api/integrations/website/:brandProfileId/generate-token', reg: "app.post('/api/integrations/website/:brandProfileId/generate-token'" },
    { line: 5156, route: 'POST /api/integrations/website/:brandProfileId/generate-beacon-key', reg: "app.post('/api/integrations/website/:brandProfileId/generate-beacon-key'" },
    { line: 5179, route: 'POST /api/integrations/website/:brandProfileId/test', reg: "app.post('/api/integrations/website/:brandProfileId/test'" },
    { line: 5245, route: 'DELETE /api/integrations/website/:brandProfileId', reg: "app.delete('/api/integrations/website/:brandProfileId'" },
    { line: 10021, route: 'POST /api/geo/track/:brandProfileId', reg: "app.post('/api/geo/track/:brandProfileId'" },
  ];

  for (const site of SITES) {
    it(`${site.route} (line ~${site.line}) calls the shared helper and 403s on false`, () => {
      const regIdx = src.indexOf(site.reg);
      expect(regIdx).toBeGreaterThan(-1);
      const callIdx = src.indexOf('await verifyBrandAccess(', regIdx);
      expect(callIdx).toBeGreaterThan(regIdx);
      const lineStart = src.lastIndexOf('\n', callIdx) + 1;
      const lineEnd = src.indexOf('\n', callIdx);
      const line = src.slice(lineStart, lineEnd);
      expect(line).toContain('res.status(403)');
    });
  }
});

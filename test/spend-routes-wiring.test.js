import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #675 part 3: two anonymous spend routes must require a session.
//   POST /api/utils/shorten-url        (server.js, Bitly quota)
//   POST /api/publishing/generate-post-copy (publishing-publish.js, LLM spend)
// Neither writes brand data; both let a stranger spend money. The only client
// caller of each is PublishingQueuePage.tsx (signed-in, mounted under
// AppProvider at /app/publishing-queue, fetch carries the Clerk Bearer via the
// global interceptor + explicit `ah` headers). No server-internal or script
// callers exist. requireAuth on the registration is the gate; the handlers are
// unchanged. Static wiring scan (server.js boots on import, so tests never
// import it) + a direct requireAuth 401 proof.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
}));
import { requireAuth } from '../src/server/auth.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(__dirname, '..', rel), 'utf8');

describe('spend-route wiring — requireAuth on both registrations (issue #675)', () => {
  it('shorten-url is registered with requireAuth', () => {
    expect(read('server.js')).toMatch(
      /app\.post\('\/api\/utils\/shorten-url',\s*requireAuth,/
    );
  });
  it('generate-post-copy is registered with requireAuth', () => {
    expect(read('src/server/routes/publishing-publish.js')).toMatch(
      /router\.post\('\/generate-post-copy',\s*requireAuth,/
    );
  });
  it('publishing-publish.js imports requireAuth', () => {
    expect(read('src/server/routes/publishing-publish.js')).toMatch(
      /import\s*\{[^}]*requireAuth[^}]*\}\s*from\s*'\.\.\/auth\.js'/
    );
  });
});

describe('requireAuth — 401 without a session (the spend-route gate)', () => {
  it('refuses a credential-less request', async () => {
    const req = { headers: {}, query: {} };
    const res = { statusCode: null, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    const next = vi.fn();
    await requireAuth(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Unauthorized' });
    expect(next).not.toHaveBeenCalled();
  });
});
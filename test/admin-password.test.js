import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { isValidAdminPassword } from '../src/server/auth.js';
import { zernioGuard } from '../src/server/zernio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(__dirname, '..', rel), 'utf8');

// Issue #675 part 1: the admin-password bypass fails OPEN when
// ADMIN_RELAY_PASSWORD is unset, because `undefined === undefined` is true.
// The helper must return true ONLY when the env var is a non-empty string AND
// the supplied value equals it. Unset means "no bypass", never "everyone
// bypasses". Every former bare-comparison site must call the helper.

describe('isValidAdminPassword — the single bypass gate', () => {
  let saved;
  beforeEach(() => { saved = process.env.ADMIN_RELAY_PASSWORD; });
  afterEach(() => {
    if (saved === undefined) delete process.env.ADMIN_RELAY_PASSWORD;
    else process.env.ADMIN_RELAY_PASSWORD = saved;
  });

  describe('env var UNSET — no bypass for anyone', () => {
    beforeEach(() => { delete process.env.ADMIN_RELAY_PASSWORD; });
    it('refuses an absent password (the original fail-open hole)', () => {
      expect(isValidAdminPassword(undefined)).toBe(false);
    });
    it('refuses an empty string', () => {
      expect(isValidAdminPassword('')).toBe(false);
    });
    it('refuses any arbitrary string', () => {
      expect(isValidAdminPassword('anything')).toBe(false);
    });
    it('refuses null', () => {
      expect(isValidAdminPassword(null)).toBe(false);
    });
  });

  describe('env var SET — only the matching password passes', () => {
    beforeEach(() => { process.env.ADMIN_RELAY_PASSWORD = 's3cret-relay'; });
    it('accepts the exact matching password', () => {
      expect(isValidAdminPassword('s3cret-relay')).toBe(true);
    });
    it('refuses an absent password', () => {
      expect(isValidAdminPassword(undefined)).toBe(false);
    });
    it('refuses an empty string', () => {
      expect(isValidAdminPassword('')).toBe(false);
    });
    it('refuses a wrong password', () => {
      expect(isValidAdminPassword('wrong')).toBe(false);
    });
    it('refuses null', () => {
      expect(isValidAdminPassword(null)).toBe(false);
    });
  });

  describe('env var set to EMPTY STRING — still no bypass', () => {
    beforeEach(() => { process.env.ADMIN_RELAY_PASSWORD = ''; });
    it('refuses an empty supplied password', () => {
      expect(isValidAdminPassword('')).toBe(false);
    });
    it('refuses an absent password', () => {
      expect(isValidAdminPassword(undefined)).toBe(false);
    });
  });
});

describe('bypass-site wiring — no bare === comparison left (issue #675)', () => {
  const routeFiles = [
    'server.js',
    'src/server/routes/analytics.js',
    'src/server/routes/publishing-publish.js',
  ];

  it.each(routeFiles)('%s has no bare === process.env.ADMIN_RELAY_PASSWORD', (rel) => {
    expect(read(rel)).not.toMatch(/===\s*process\.env\.ADMIN_RELAY_PASSWORD/);
  });

  it.each(routeFiles)('%s imports and calls isValidAdminPassword', (rel) => {
    const src = read(rel);
    expect(src).toMatch(/isValidAdminPassword/);
    expect(src).toMatch(/import\s*\{[^}]*isValidAdminPassword[^}]*\}\s*from/);
  });

  it('the helper lives in src/server/auth.js next to requireAuth', () => {
    const src = read('src/server/auth.js');
    expect(src).toMatch(/export\s+function\s+isValidAdminPassword/);
    expect(src).toMatch(/requireAuth/);
  });

  it('server.js uses the helper at all three former === bypass sites', () => {
    // The three bypass ASSIGNMENTS (distill isCron, cold-scan isAdmin, track isCron).
    // Match `= isValidAdminPassword(...)` so the negated !== guards (`!isValidAdminPassword`)
    // added by the correction are not counted here — they have their own per-site test below.
    const calls = read('server.js').match(/= isValidAdminPassword\(req\.body\?\.adminPassword\)/g) || [];
    expect(calls.length).toBe(3);
  });

  it('analytics.js uses the helper at both former === bypass sites', () => {
    const calls = read('src/server/routes/analytics.js').match(/isValidAdminPassword\(req\.body\?\.adminPassword\)/g) || [];
    expect(calls.length).toBe(2);
  });

  it('publishing-publish.js uses the helper at its former === bypass site', () => {
    const calls = read('src/server/routes/publishing-publish.js').match(/isValidAdminPassword\(req\.body\?\.adminPassword\)/g) || [];
    expect(calls.length).toBe(1);
  });
});

// ── Correction (main Gibson, 2026-11-29): the 18 `!==` GUARD sites fail open the
// same way. `undefined !== undefined` is false, so with the env unset the `if`
// never fires and the handler runs — relay SQL, key minting, brand deletion.
// Every comparison against ADMIN_RELAY_PASSWORD, both operators, must go through
// the helper. A guard becomes `if (!isValidAdminPassword(X)) return <error>`:
// env unset → helper false → !false true → guard fires → refused.

function serverJsFiles() {
  const files = ['server.js'];
  const walk = (dir) => {
    for (const e of readdirSync(join(__dirname, '..', dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.js')) files.push(rel);
    }
  };
  walk('src/server');
  return files;
}

describe('no bare comparison of EITHER operator against ADMIN_RELAY_PASSWORD', () => {
  const files = serverJsFiles().filter((f) => f !== 'src/server/auth.js');

  it.each(files)('%s has no === or !== against process.env.ADMIN_RELAY_PASSWORD', (rel) => {
    expect(read(rel)).not.toMatch(/[!=]==\s*process\.env\.ADMIN_RELAY_PASSWORD/);
  });

  it('auth.js references the pattern only in the helper comment, never in code', () => {
    const hits = read('src/server/auth.js').split('\n').filter((l) => /[!=]==\s*process\.env\.ADMIN_RELAY_PASSWORD/.test(l));
    expect(hits.length).toBeGreaterThan(0); // the explanatory comment survives
    for (const l of hits) expect(l.trim().startsWith('//')).toBe(true);
  });
});

describe('the 18 former !== guards now negate the helper (issue #675 correction)', () => {
  // server.js boots the DB pool + listener on import, so its inline handlers are
  // verified by static wiring (same approach as the === bypass sites). Each entry
  // asserts the route's gate is !isValidAdminPassword(<the same value the old
  // comparison compared>). zernioGuard is importable and gets a behavioral test.
  const guards = [
    { method: 'get', path: '/api/admin/facebook/diag', arg: 'adminPassword' },
    { method: 'post', path: '/api/admin/backfill-facebook-zernio-ids', arg: 'req.query.adminPassword' },
    { method: 'post', path: '/api/admin/backfill-linkedin-zernio-ids', arg: 'req.query.adminPassword' },
    { method: 'post', path: '/api/admin/seed-brain', arg: 'req.body?.adminPassword' },
    { method: 'get', path: '/api/admin/scrape-log', arg: 'req.query.adminPassword' },
    { method: 'post', path: '/api/admin/mark-unpublished', arg: 'adminPassword' },
    { method: 'post', path: '/api/admin/reset-brand-paid', arg: 'adminPassword' },
    { method: 'post', path: '/api/cron/sweep-expired-previews', arg: 'adminPassword' },
    { method: 'post', path: '/api/admin/indexnow/backfill', arg: 'req.body?.adminPassword' },
    { method: 'post', path: '/api/admin/indexnow/submit', arg: 'req.body?.adminPassword' },
    { method: 'post', path: '/api/admin/api-keys', arg: 'req.body?.adminPassword' },
    { method: 'get', path: '/api/admin/api-keys', arg: 'req.query?.adminPassword' },
    { method: 'delete', path: '/api/admin/api-keys/:id', arg: 'req.body?.adminPassword' },
    { method: 'post', path: '/api/admin/relay', arg: 'adminPassword' },
    { method: 'post', path: '/api/geo/track-all', arg: 'req.body?.adminPassword' },
    { method: 'post', path: '/api/admin/digest/send/:brandProfileId', arg: 'adminPassword' },
    { method: 'post', path: '/api/digest/send-all', arg: 'adminPassword' },
  ];
  const lines = read('server.js').split('\n');

  it.each(guards)('$method $path gates with !isValidAdminPassword($arg)', ({ method, path, arg }) => {
    const idx = lines.findIndex((l) => l.includes(`app.${method}('${path}'`));
    expect(idx).toBeGreaterThanOrEqual(0);
    const window = lines.slice(idx, idx + 8).join('\n');
    expect(window).toContain(`!isValidAdminPassword(${arg})`);
  });

  it('zernioGuard gates with !isValidAdminPassword and imports the helper', () => {
    const z = read('src/server/zernio.js');
    expect(z).toContain('!isValidAdminPassword(req.body?.adminPassword)');
    expect(z).toMatch(/import\s*\{[^}]*isValidAdminPassword[^}]*\}\s*from\s*'\.\/auth\.js'/);
  });

  it('server.js has exactly 17 negated-helper guards', () => {
    const calls = read('server.js').match(/!isValidAdminPassword\(/g) || [];
    expect(calls.length).toBe(17);
  });

  it('the seed-brain comment no longer claims a false fail-closed', () => {
    const src = read('server.js');
    expect(src).not.toMatch(/fails closed if no body parser ran/);
  });
});

describe('zernioGuard — env-unset fail-open closed (behavioral, issue #675 correction)', () => {
  function withEnv(env, fn) {
    const saved = {};
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k];
      if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
    }
    try { return fn(); } finally {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
    }
  }
  const callGuard = (host, body, env) => withEnv(env, () => {
    let status = null;
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    const out = zernioGuard({ headers: { host }, body }, res);
    return { out, status };
  });
  const DEV = 'dev.forgeintelligence.ai';
  const KEY = { ZERNIO_API_KEY: 'zk_live_test' };

  it('env UNSET + no password → refused 403 (the original fail-open hole)', () => {
    expect(callGuard(DEV, {}, { ADMIN_RELAY_PASSWORD: undefined, ...KEY })).toEqual({ out: false, status: 403 });
  });
  it('env UNSET + any password → refused 403', () => {
    expect(callGuard(DEV, { adminPassword: 'anything' }, { ADMIN_RELAY_PASSWORD: undefined, ...KEY })).toEqual({ out: false, status: 403 });
  });
  it('env SET + matching password → passes', () => {
    expect(callGuard(DEV, { adminPassword: 'secret' }, { ADMIN_RELAY_PASSWORD: 'secret', ...KEY })).toEqual({ out: true, status: null });
  });
  it('env SET + no password → refused 403', () => {
    expect(callGuard(DEV, {}, { ADMIN_RELAY_PASSWORD: 'secret', ...KEY })).toEqual({ out: false, status: 403 });
  });
  it('env SET + wrong password → refused 403', () => {
    expect(callGuard(DEV, { adminPassword: 'nope' }, { ADMIN_RELAY_PASSWORD: 'secret', ...KEY })).toEqual({ out: false, status: 403 });
  });
});
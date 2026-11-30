import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { isValidAdminPassword } from '../src/server/auth.js';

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

describe('bypass-site wiring — no bare comparison left (issue #675)', () => {
  // The only place a direct comparison against process.env.ADMIN_RELAY_PASSWORD
  // may live is the helper itself in src/server/auth.js. Every route file that
  // formerly used the bare `===` must now call isValidAdminPassword.
  const routeFiles = [
    'server.js',
    'src/server/routes/analytics.js',
    'src/server/routes/publishing-publish.js',
  ];

  it.each(routeFiles)('%s has no bare === process.env.ADMIN_RELAY_PASSWORD', (rel) => {
    const src = read(rel);
    expect(src).not.toMatch(/===\s*process\.env\.ADMIN_RELAY_PASSWORD/);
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

  it('server.js uses the helper at all three former bypass sites', () => {
    const src = read('server.js');
    // distill, geo/cold-scan, geo/track — three isCron/isAdmin assignments
    const calls = src.match(/isValidAdminPassword\(req\.body\?\.adminPassword\)/g) || [];
    expect(calls.length).toBe(3);
  });

  it('analytics.js uses the helper at both former bypass sites', () => {
    const src = read('src/server/routes/analytics.js');
    const calls = src.match(/isValidAdminPassword\(req\.body\?\.adminPassword\)/g) || [];
    expect(calls.length).toBe(2);
  });

  it('publishing-publish.js uses the helper at its former bypass site', () => {
    const src = read('src/server/routes/publishing-publish.js');
    const calls = src.match(/isValidAdminPassword\(req\.body\?\.adminPassword\)/g) || [];
    expect(calls.length).toBe(1);
  });
});
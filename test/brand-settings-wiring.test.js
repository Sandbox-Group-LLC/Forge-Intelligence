import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverSrc = readFileSync(join(__dirname, '..', 'server.js'), 'utf8');

// Regression guard for issue #671: PATCH /api/brand-settings/:brandProfileId
// shipped with NO auth middleware while the GET beside it is requireAuth —
// anyone holding a public brand id could overwrite its settings/factualGround.
// Static source scan, same approach as route-inventory.test.js: server.js boots
// the DB pool and listener on import, so tests never import it. If this fails,
// the route lost its gate (or the handler was renamed/moved without updating
// the registration) — restore requireAuth + the ownership-guarded handler.
describe('brand-settings PATCH wiring (issue #671)', () => {
  it('registers the route with requireAuth and the gated handler', () => {
    expect(serverSrc).toMatch(
      /app\.patch\('\/api\/brand-settings\/:brandProfileId',\s*requireAuth,\s*patchBrandSettings\)/
    );
  });

  it('imports the handler from src/server/brand-settings.js', () => {
    expect(serverSrc).toMatch(
      /import\s*\{[^}]*patchBrandSettings[^}]*\}\s*from\s*'\.\/src\/server\/brand-settings\.js'/
    );
  });
});

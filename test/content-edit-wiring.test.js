import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const contentSrc = readFileSync(join(__dirname, '..', 'src', 'server', 'routes', 'content.js'), 'utf8');

// Regression guard for issue #674: PATCH /api/content/:brandSafeId/:contentId
// shipped with NO auth middleware and interpolated the path segment straight
// into a table name — anyone could overwrite any article's title/article_json.
// Static source scan (the router module is mounted by server.js, which boots on
// import). If this fails, the route lost its gate — restore requireAuth + the
// ownership-guarded, brand-resolving handler.
describe('content PATCH wiring (issue #674)', () => {
  it('registers PATCH /:brandSafeId/:contentId with requireAuth and the gated handler', () => {
    expect(contentSrc).toMatch(
      /router\.patch\('\/:brandSafeId\/:contentId',\s*requireAuth,\s*patchContent\)/
    );
  });

  it('imports the handler from src/server/content-edit.js', () => {
    expect(contentSrc).toMatch(
      /import\s*\{\s*patchContent\s*\}\s*from\s*'\.\.\/content-edit\.js'/
    );
  });
});

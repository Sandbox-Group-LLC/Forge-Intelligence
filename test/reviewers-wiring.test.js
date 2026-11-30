import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverSrc = readFileSync(join(__dirname, '..', 'server.js'), 'utf8');

// Regression guard for issue #674: POST /api/reviewers and DELETE
// /api/reviewers/:id shipped with NO auth middleware while the GET beside them
// is requireAuth — anyone could insert a reviewer for any public brand id, or
// delete any reviewer by row id. Static source scan, same approach as
// brand-settings-wiring.test.js: server.js boots the DB pool and listener on
// import, so tests never import it. If this fails, a route lost its gate (or
// the handler was renamed/moved without updating the registration) — restore
// requireAuth + the ownership-guarded handler.
describe('reviewers write wiring (issue #674)', () => {
  it('registers POST /api/reviewers with requireAuth and the gated handler', () => {
    expect(serverSrc).toMatch(
      /app\.post\('\/api\/reviewers',\s*requireAuth,\s*postReviewer\)/
    );
  });

  it('registers DELETE /api/reviewers/:id with requireAuth and the gated handler', () => {
    expect(serverSrc).toMatch(
      /app\.delete\('\/api\/reviewers\/:id',\s*requireAuth,\s*deleteReviewer\)/
    );
  });

  it('imports the handlers from src/server/reviewers.js', () => {
    expect(serverSrc).toMatch(
      /import\s*\{\s*postReviewer,\s*deleteReviewer\s*\}\s*from\s*'\.\/src\/server\/reviewers\.js'/
    );
  });
});

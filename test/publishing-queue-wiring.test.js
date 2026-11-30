import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const queueSrc = readFileSync(join(__dirname, '..', 'src', 'server', 'routes', 'publishing-queue.js'), 'utf8');

// Regression guard for issue #674: PATCH /queue/:id/title, PATCH /queue/:itemId
// and POST /backfill-queue shipped with NO auth middleware — anyone could edit
// any queue item's title/channels/schedule/status, or run the platform-wide
// backfill. Static source scan (the router module is mounted by server.js,
// which boots on import). If this fails, a route lost its gate — restore
// requireAuth + the ownership-guarded (or super-admin-guarded) handler.
describe('publishing-queue write wiring (issue #674)', () => {
  it('registers PATCH /queue/:id/title with requireAuth and the gated handler', () => {
    expect(queueSrc).toMatch(
      /router\.patch\('\/queue\/:id\/title',\s*requireAuth,\s*patchQueueTitle\)/
    );
  });

  it('registers PATCH /queue/:itemId with requireAuth and the gated handler', () => {
    expect(queueSrc).toMatch(
      /router\.patch\('\/queue\/:itemId',\s*requireAuth,\s*patchQueueItem\)/
    );
  });

  it('registers POST /backfill-queue with requireAuth and the gated handler', () => {
    expect(queueSrc).toMatch(
      /router\.post\('\/backfill-queue',\s*requireAuth,\s*backfillQueue\)/
    );
  });

  it('imports the handlers from src/server/publishing-queue-writes.js', () => {
    expect(queueSrc).toMatch(
      /import\s*\{\s*patchQueueTitle,\s*patchQueueItem,\s*backfillQueue\s*\}\s*from\s*'\.\.\/publishing-queue-writes\.js'/
    );
  });
});

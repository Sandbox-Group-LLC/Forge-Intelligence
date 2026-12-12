import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Neon idle gate for the scheduled-publish tick (Agentcy cost audit, 2026-12-12).
// The 60-second tick used to SELECT publishing_queue even when nothing was
// scheduled, which kept the database awake. Mocked pool and fake timers; the
// module holds its next-due time in memory, so every test loads it afresh.
vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('../src/server/llm.js', () => ({ anthropic: {}, claudeText: vi.fn() }));
vi.mock('../src/server/zernio.js', () => ({
  callZernio: vi.fn(), zernioPublish: vi.fn(), getOrCreateZernioProfile: vi.fn(),
}));
vi.mock('../src/server/x.js', () => ({
  buildXOAuthHeader: vi.fn(), uploadXMedia: vi.fn(), refreshXOAuth2Token: vi.fn(),
}));
vi.mock('../src/server/ghost.js', () => ({ buildGhostJWT: vi.fn() }));

const { pool } = await import('../src/server/db.js');
const MIN = Date.parse('2026-12-12T12:00:00Z');

async function fresh() {
  vi.resetModules();
  return import('../src/server/routes/publishing-publish.js');
}

function emptyQueue() {
  // min(scheduled_at) → none; the due SELECT → no rows
  pool.query.mockImplementation(async (sql) => ({ rows: /min\(scheduled_at\)/i.test(sql) ? [{ next: null }] : [] }));
}

beforeEach(() => {
  pool.query.mockReset();
  emptyQueue();
  vi.useFakeTimers();
  vi.setSystemTime(MIN);
});
afterEach(() => vi.useRealTimers());

describe('scheduled-publish tick: no query while nothing is due', () => {
  it('an idle tick makes no query at all', async () => {
    const pub = await fresh();
    await pub.runScheduledPublishes({ force: true }); // the boot tick primes the next-due time
    expect(pool.query).toHaveBeenCalledTimes(3); // min(scheduled_at), the due SELECT, then min again on an empty queue
    pool.query.mockClear();
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(60_000); await pub.runScheduledPublishes(); }
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('a schedule time in the future wakes the tick at that time, not before', async () => {
    const pub = await fresh();
    await pub.runScheduledPublishes({ force: true });
    pool.query.mockClear();
    pub.noteScheduledAt(new Date(MIN + 5 * 60_000).toISOString());
    vi.advanceTimersByTime(4 * 60_000);
    await pub.runScheduledPublishes();
    expect(pool.query).not.toHaveBeenCalled();
    vi.advanceTimersByTime(61_000);
    await pub.runScheduledPublishes();
    expect(pool.query.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/scheduled_at <= NOW\(\)/);
  });

  it('an earlier time lowers the next-due time; a later or bad one does not', async () => {
    const pub = await fresh();
    pub.noteScheduledAt(new Date(MIN + 30 * 60_000).toISOString());
    vi.advanceTimersByTime(31 * 60_000);
    await pub.runScheduledPublishes(); // backstop is due at boot state, so this reads the queue
    expect(pool.query.mock.calls.length).toBeGreaterThanOrEqual(1);
    pool.query.mockClear();
    emptyQueue();
    pub.noteScheduledAt(new Date(MIN + 60 * 60_000).toISOString());
    pub.noteScheduledAt('not a date');
    vi.advanceTimersByTime(60_000);
    await pub.runScheduledPublishes();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('a row that becomes scheduled with no time wakes the very next tick', async () => {
    const pub = await fresh();
    await pub.runScheduledPublishes({ force: true });
    pool.query.mockClear();
    pub.wakeScheduledPublisher();
    await pub.runScheduledPublishes();
    expect(pool.query.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('force always reads the queue (the boot tick)', async () => {
    const pub = await fresh();
    await pub.runScheduledPublishes({ force: true });
    expect(pool.query.mock.calls.length).toBe(3);
    pool.query.mockClear();
    await pub.runScheduledPublishes({ force: true });
    expect(pool.query.mock.calls.length).toBe(3);
  });

  it('the 15-minute backstop re-reads the queue, then the tick is idle again', async () => {
    const pub = await fresh();
    await pub.runScheduledPublishes({ force: true });
    pool.query.mockClear();
    vi.advanceTimersByTime(14 * 60_000);
    for (let i = 0; i < 14; i++) await pub.runScheduledPublishes();
    expect(pool.query).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2 * 60_000);
    await pub.runScheduledPublishes();
    expect(pool.query.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/min\(scheduled_at\)/i);
    pool.query.mockClear();
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(60_000); await pub.runScheduledPublishes(); }
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('PATCH /queue/:itemId tells the tick', () => {
  it('a scheduled time in the request lowers the next-due time; a scheduled status wakes it', async () => {
    const { patchQueueItem } = await import('../src/server/publishing-queue-writes.js');
    const { jwtVerify } = await import('jose');
    const auth = await import('../src/server/auth.js');
    // Owner check passes for this caller
    vi.spyOn(auth, 'verifyBrandAccess').mockResolvedValue(true);
    pool.query.mockImplementation(async (sql) => {
      if (/SELECT brand_profile_id/i.test(sql)) return { rows: [{ brand_profile_id: 'b' }] };
      return { rows: [] };
    });
    const res = { status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await patchQueueItem({ params: { itemId: 'i1' }, body: { scheduledAt: new Date(MIN + 60_000).toISOString() }, userId: 'u' }, res);
    expect(res.body).toEqual({ success: true });
    pool.query.mockClear();
    const pub = await import('../src/server/routes/publishing-publish.js');
    vi.advanceTimersByTime(61_000);
    await pub.runScheduledPublishes();
    expect(pool.query.mock.calls.length).toBeGreaterThanOrEqual(1);
    void jwtVerify;
  });
});

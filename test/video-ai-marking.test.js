import { describe, it, expect, vi, beforeEach } from 'vitest';

// GET /api/video/:id finalizes a render. Art. 50(2): it must XMP-mark the MP4
// before reporting 'done', and fail closed (status 'error') if marking fails.
const query = vi.fn();
vi.mock('../src/server/db.js', () => ({ pool: { query: (...a) => query(...a) } }));
vi.mock('../src/server/auth.js', () => ({ verifyBrandAccess: vi.fn(async () => true) }));
const getReelProgress = vi.fn();
const markReelAsAiGenerated = vi.fn();
vi.mock('../src/server/video.js', () => ({
  videoConfigured: () => true, buildBrand: vi.fn(), brandContextFor: vi.fn(), storyboardFromBrief: vi.fn(),
  resolveDirection: vi.fn(), presignMusicBed: vi.fn(), synthesizeScenes: vi.fn(), normalizeTargetSeconds: vi.fn(),
  renderReel: vi.fn(), getReelProgress: (...a) => getReelProgress(...a), videoArcs: vi.fn(), presignShotKeys: vi.fn(),
  MAX_USER_SHOTS: 6, ttsHealth: vi.fn(), pronunciationsFor: vi.fn(), VOICES: {}, MUSIC_BEDS: {}, THEMES: {}, LENGTH_BUDGETS: {},
  refineStoryboard: vi.fn(), guardRefineInstruction: vi.fn(), screensEnabled: () => false,
  markReelAsAiGenerated: (...a) => markReelAsAiGenerated(...a),
}));

const { default: router } = await import('../src/server/routes/video.js');
const handler = router.stack.find((l) => l.route?.path === '/:id' && l.route.methods.get).route.stack[0].handle;

const ROW = { id: 'v1', brand_profile_id: 'b1', status: 'rendering', render_id: 'r1', bucket_name: 'bkt' };
const OUT = 'https://bkt.s3.us-east-1.amazonaws.com/renders/r1/out.mp4';

function res() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
const updates = () => query.mock.calls.filter(([sql]) => /^UPDATE generated_videos/.test(sql)).map(([, v]) => v);

beforeEach(() => {
  query.mockReset();
  query.mockImplementation(async (sql) => (/SELECT \* FROM generated_videos/.test(sql) ? { rows: [{ ...ROW }] } : { rows: [] }));
  getReelProgress.mockReset().mockResolvedValue({ done: true, overallProgress: 1, outputFile: OUT });
  markReelAsAiGenerated.mockReset();
});

describe('video poll: AI marking before done', () => {
  it('marks the MP4, then reports done', async () => {
    markReelAsAiGenerated.mockResolvedValue({ key: 'renders/r1/out.mp4', alreadyMarked: false });
    const r = res();
    await handler({ params: { id: 'v1' }, userId: 'u1' }, r);
    expect(markReelAsAiGenerated).toHaveBeenCalledWith('bkt', OUT);
    expect(r.body.status).toBe('done');
    expect(r.body.outputUrl).toBe(OUT);
    expect(updates().some((v) => v.includes('done') && v.includes(OUT))).toBe(true);
  });

  it('fails closed: marking error -> status error, no output URL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    markReelAsAiGenerated.mockRejectedValue(new Error('AccessDenied'));
    const r = res();
    await handler({ params: { id: 'v1' }, userId: 'u1' }, r);
    expect(r.body.status).toBe('error');
    expect(r.body.outputUrl).toBeNull();
    expect(r.body.error).toMatch(/AI-generated marking/);
    expect(updates().some((v) => v.includes('done'))).toBe(false);
  });
});

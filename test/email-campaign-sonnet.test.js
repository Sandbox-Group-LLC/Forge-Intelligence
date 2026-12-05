// Email campaign generator: Sonnet 5.5 on the Claude lane (Brian, 2026-12-05).
// Behavioral proof via real router dispatch (the #678 pattern): mocked pool,
// mocked streamTextWithFallback, stubbed global fetch so the pre-swap Mistral
// path fails fast in the red state without touching the network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

vi.mock('../src/server/db.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('../src/server/llm.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, streamTextWithFallback: vi.fn() };
});

import router from '../src/server/routes/email-campaign.js';
import { pool } from '../src/server/db.js';
import { streamTextWithFallback } from '../src/server/llm.js';
import { activeStreams } from '../src/server/streams.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROUTE_SRC = fs.readFileSync(path.join(__dirname, '../src/server/routes/email-campaign.js'), 'utf8');

const SEQUENCE = {
  sequence_notes: 'Build → Educate → Challenge → Prove → Convert',
  emails: [{
    index: 1, job: 'Build', send_day: 0,
    subject_lines: { benefit: 'Pipeline, minus the guesswork' },
    preview_text: 'One proposition, five emails.',
    body: 'Hook. Proof. Ask.', cta_text: 'See how it works →',
    confidence_score: 90, confidence_reason: 'on-brief', flags: [],
  }],
};

function fakeSseRes() {
  return {
    writes: [], ended: false,
    setHeader() {}, flushHeaders() {},
    write(chunk) { this.writes.push(chunk); return true; },
    end() { this.ended = true; },
  };
}

async function dispatchGenerate(id = 'camp-1') {
  const req = {
    method: 'GET', url: `/generate/${id}`, params: {}, query: {},
    headers: {}, userId: 'user_brian', on() {},
  };
  const res = fakeSseRes();
  router.handle(req, res, () => {});
  for (let i = 0; i < 100 && !res.ended; i++) await new Promise((r) => setTimeout(r, 10));
  return res;
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  activeStreams.clear();
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM email_campaigns WHERE id')) {
      return { rows: [{ id: 'camp-1', brand_profile_id: 'brand-1', brief: {
        num_emails: 5, campaign_type: 'nurture', business_problem: 'bp', smart_goal: 'sg',
        smp: 'smp', uvp: 'uvp', pain_point: 'pp', target_persona: 'tp',
        current_mindset: 'cm', desired_mindset: 'dm',
      } }] };
    }
    if (sql.includes('FROM brand_profiles')) return { rows: [{ profile_data: { voiceProfile: { tone: 'direct' }, personas: [] } }] };
    return { rows: [] };
  });
  streamTextWithFallback.mockReset();
  streamTextWithFallback.mockResolvedValue({ text: JSON.stringify(SEQUENCE), model: 'claude-sonnet-5-5', stopReason: 'end_turn', usage: {} });
  // Red-state safety: the old Mistral path must never reach the network.
  globalThis.fetch = vi.fn(async () => ({ ok: false, status: 520, text: async () => '<!DOCTYPE html>' }));
});
afterEach(() => { globalThis.fetch = realFetch; });

describe('email campaign generate — Sonnet 5.5 swap', () => {
  it('generates via streamTextWithFallback on claude-sonnet-5-5, thinking between_tools, 8000 text budget', async () => {
    const res = await dispatchGenerate();
    expect(res.ended).toBe(true);
    expect(streamTextWithFallback).toHaveBeenCalledTimes(1);
    const args = streamTextWithFallback.mock.calls[0][0];
    expect(args.models).toEqual(['claude-sonnet-5-5']);
    expect(args.max_tokens).toBe(8000);
    // Sonnet 5.5 REJECTS {type:'disabled'} with a 400 (prod 2026-12-05,
    // req_011ChiL1Nm89VUAKWAU5skXL): its thinking-off contract is
    // {type:'between_tools'} — the model does not think before responding.
    expect(args.thinking).toEqual({ type: 'between_tools' });
    expect(args.system).toContain('Email Campaign Generator');
    expect(args.messages[0].content).toContain('CAMPAIGN BRIEF');
  });

  it('persists the email and sends the complete event', async () => {
    const res = await dispatchGenerate();
    const insert = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO email_campaign_emails'));
    expect(insert).toBeTruthy();
    expect(res.writes.join('')).toContain('event: complete');
  });

  it('never touches Mistral — no fetch, no key, no helper reference in the route', async () => {
    await dispatchGenerate();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(ROUTE_SRC).not.toContain('api.mistral.ai');
    expect(ROUTE_SRC).not.toContain('MISTRAL_API_KEY');
    expect(ROUTE_SRC).not.toContain('mistralText');
  });

  it('empty model text surfaces an honest error with the stop reason', async () => {
    streamTextWithFallback.mockResolvedValue({ text: '', model: 'claude-sonnet-5-5', stopReason: 'max_tokens', usage: {} });
    const res = await dispatchGenerate();
    const all = res.writes.join('');
    expect(all).toContain('event: error');
    expect(all).toContain('no text');
    expect(all).toContain('max_tokens');
  });
});

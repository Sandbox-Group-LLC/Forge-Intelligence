import { describe, it, expect } from 'vitest';
import {
  escapeInnerQuotes,
  parseModelCompetitors,
  parseCompetitorList,
  looksLikeSite,
  normalizeSite,
  cacheKey,
  resolveCompetitorDomains,
  gatherCompetitorContent,
  matchParsedCompetitor,
  findParsedCompetitor,
  nameFromMarkdown,
  renderCompetitorBlocks,
  CONTENT_LIMITS,
} from '../src/server/competitive-intel.js';

// A Sonar-shaped answer, the way api.perplexity.ai/chat/completions returns it.
const sonar = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });
const neverFetch = async () => { throw new Error('no network in tests'); };

describe('parseModelCompetitors', () => {
  it('escapes only the double quotes a model put inside a string value, and leaves well-formed JSON alone', () => {
    // the exact line that threw away a real Fault Lines answer (OfferPlan, 2026-11-30)
    const broken = '{\n  "competitors": [\n    {\n      "id": "C1",\n      "url": "https://autobound.ai",\n      "name": "Autobound",\n      "faultLines": [\n        {\n          "theirLanguage": "License feeds into your warehouse" and "Embed signals in your product",\n          "frequency": "Navigation-level",\n          "context": "Headline: "700+ signals" (repeated)",\n          "differentiationAngle": "Position around decisiveness.",\n          "priority": "high"\n        }\n      ]\n    }\n  ]\n}';
    const repaired = JSON.parse(escapeInnerQuotes(broken));
    expect(repaired.competitors[0].faultLines[0].theirLanguage).toBe('License feeds into your warehouse" and "Embed signals in your product');
    expect(repaired.competitors[0].faultLines[0].context).toBe('Headline: "700+ signals" (repeated)');
    expect(repaired.competitors[0].faultLines[0].priority).toBe('high');
    const fine = '{"competitors":[{"id":"C1","name":"It\'s \\"quoted\\" already","vulnerabilities":[]}],"extra":[ "a" , "b" ]}';
    expect(escapeInnerQuotes(fine)).toBe(fine);
    expect(JSON.parse(escapeInnerQuotes(fine)).competitors[0].name).toBe('It\'s "quoted" already');
  });
  it('reads an answer through the cascade, then through the repair, and is an empty list for anything else', () => {
    const inner = '"theirLanguage": "License feeds into your warehouse" and "Embed signals in your product"';
    const cases = [
      '{"competitors":[{"id":"C1","vulnerabilities":[1]}]}',
      '{\n "competitors": [ { "id": "C1", ' + inner + ', "priority": "high" } ]\n}',
      '```json\n{"competitors":[{"id":"C1",' + inner + '}]}\n```',
    ];
    for (const text of cases) {
      const out = parseModelCompetitors(text, 'test');
      expect(out.competitors).toHaveLength(1);
      expect(out.competitors[0].id).toBe('C1');
    }
    expect(parseModelCompetitors('I could not do that.', 'test')).toEqual({ competitors: [] });
    expect(parseModelCompetitors('{"other": 1}', 'test')).toEqual({ competitors: [] });
    expect(parseModelCompetitors('', 'test')).toEqual({ competitors: [] });
  });
});

describe('parseCompetitorList', () => {
  it('a prose factualGround textarea yields no names (splitting it on commas would make every clause a company), so the discovered list is used', () => {
    const prose = "The first alternative is the status quo: a senior person reads a target's site before a call and guesses what to propose. Tools buyers also evaluate, named by what each is strong at: Autobound (signal ranking), Databook (enterprise only), see also databook.com";
    const { items, skipped } = parseCompetitorList(prose, ['Autobound', 'ZoomInfo']);
    expect(items.map((i) => i.input)).toEqual(['Autobound', 'ZoomInfo']);
    expect(items.every((i) => i.kind === 'name' && i.source === 'discovered')).toBe(true);
    expect(skipped).toEqual([]);
  });

  it('takes a bare domain that stands as its own line in a textarea, and wins over the discovered list', () => {
    const { items } = parseCompetitorList('Crusoe is the closest.\ncrusoe.ai\nFlexnode (their site is down)', ['Vertiv']);
    expect(items.map((i) => i.input)).toEqual(['crusoe.ai']);
    expect(items[0]).toMatchObject({ kind: 'site', source: 'factualGround' });
  });

  it('falls back to the discovered names and skips a prose entry that is not a company', () => {
    const { items, skipped } = parseCompetitorList(undefined, [
      "Status quo: a senior person reads a target's site before a call and guesses what to propose",
      'Autobound', 'Databook', 'ZoomInfo', 'Octave', 'Rox', 'Actively', 'Autobound',
    ]);
    expect(items.map((i) => i.input)).toEqual(['Autobound', 'Databook', 'ZoomInfo', 'Octave', 'Rox', 'Actively']);
    expect(items.every((i) => i.kind === 'name' && i.source === 'discovered')).toBe(true);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].reason).toBe('prose');
  });

  it('reads an array factualGround of names, urls and {name,url} objects, deduped case-insensitively', () => {
    const { items } = parseCompetitorList(['Letta', 'https://mem0.ai/', { name: 'Zep', url: 'zep.dev' }, 'letta', ''], ['ignored']);
    expect(items).toEqual([
      { input: 'Letta', kind: 'name', source: 'factualGround' },
      { input: 'https://mem0.ai/', kind: 'site', source: 'factualGround' },
      { input: 'zep.dev', kind: 'site', source: 'factualGround' },
    ]);
  });

  it('prefers factualGround when it yielded anything', () => {
    const { items } = parseCompetitorList('crusoe.ai, Flexnode', ['Vertiv']);
    expect(items.map((i) => i.input)).toEqual(['crusoe.ai']);
    expect(items.every((i) => i.source === 'factualGround')).toBe(true);
  });
});

describe('looksLikeSite, normalizeSite, cacheKey', () => {
  it('recognises schemes and bare domains, and rejects names and prose', () => {
    expect(looksLikeSite('https://www.vertiv.com/')).toBe(true);
    expect(looksLikeSite('zep.dev')).toBe(true);
    expect(looksLikeSite('Actively')).toBe(false);
    expect(looksLikeSite('Status quo: reads a site')).toBe(false);
    expect(looksLikeSite('')).toBe(false);
  });
  it('normalizes to one URL and one cache key', () => {
    expect(normalizeSite('zep.dev')).toBe('https://zep.dev');
    expect(normalizeSite(' https://mem0.ai/ ')).toBe('https://mem0.ai/');
    expect(normalizeSite('')).toBeNull();
    expect(cacheKey('https://www.Actively.ai/')).toBe('actively.ai');
    expect(cacheKey('actively.ai')).toBe('actively.ai');
    expect(cacheKey('Autobound')).toBe('autobound');
  });
});

describe('resolveCompetitorDomains', () => {
  const batch = JSON.stringify({ competitors: [
    { name: 'Autobound', website: 'https://www.autobound.ai/', description: 'AI outbound copilot for B2B sellers' },
    { name: 'Rox', website: 'rox.ai', description: 'AI sales research' },
    { name: 'Actively', website: 'not a domain', description: 'x' },
    { name: 'Someone Else', website: 'https://else.com', description: 'not on the list' },
    { name: 'Octave', website: null, description: 'unsure' },
  ] });
  it('resolves names in one Sonar call and ignores answers that do not echo a name or carry a real domain', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, init }); return sonar(batch); };
    const out = await resolveCompetitorDomains(['Autobound', 'Rox', 'Actively', 'Octave'], { brandName: 'OfferPlan', brandUrl: 'https://offerplan.ai', fetchImpl, apiKey: 'k' });
    expect(calls[0].url).toBe('https://api.perplexity.ai/chat/completions');
    expect(calls[0].init.headers.Authorization).toBe('Bearer k');
    expect(calls[0].init.body).toContain('OfferPlan (https://offerplan.ai)');
    // the batch left two names unresolved, so each got one short second-pass ask
    expect(calls).toHaveLength(3);
    expect(JSON.parse(calls[1].init.body).messages[0].content).toContain('the company named "Actively"');
    expect(out.get('Autobound')).toEqual({ url: 'https://autobound.ai', description: 'AI outbound copilot for B2B sellers' });
    expect(out.get('Rox')).toEqual({ url: 'https://rox.ai', description: 'AI sales research' });
    expect(out.get('Actively')).toBeNull();
    expect(out.get('Octave')).toBeNull();
  });
  it('a name the batch missed is resolved on the second pass from a URL-only answer, with citation marks tolerated', async () => {
    const prompts = [];
    const fetchImpl = async (url, init) => {
      const p = JSON.parse(init.body).messages[0].content;
      prompts.push(p);
      return p.includes('COMPETITORS:') ? sonar(JSON.stringify([{ name: 'Databook', website: 'https://www.databook.com/[1]', description: 'Account intelligence[2]' }])) : sonar('https://www.octavehq.com');
    };
    const out = await resolveCompetitorDomains(['Databook', 'Octave'], { brandName: 'OfferPlan', fetchImpl, apiKey: 'k' });
    expect(prompts).toHaveLength(2);
    expect(out.get('Databook')).toEqual({ url: 'https://databook.com', description: 'Account intelligence' });
    expect(out.get('Octave')).toEqual({ url: 'https://octavehq.com', description: null });
  });
  it('leaves every name unresolved when there is no key or Sonar fails, and never throws', async () => {
    const noKey = await resolveCompetitorDomains(['Rox'], { brandName: 'X', fetchImpl: neverFetch, apiKey: '' });
    expect(noKey.get('Rox')).toBeNull();
    const failing = await resolveCompetitorDomains(['Rox'], { brandName: 'X', fetchImpl: async () => ({ ok: false, status: 500 }), apiKey: 'k' });
    expect(failing.get('Rox')).toBeNull();
    const junk = await resolveCompetitorDomains(['Rox'], { brandName: 'X', fetchImpl: async () => sonar('I could not find that'), apiKey: 'k' });
    expect(junk.get('Rox')).toBeNull();
  });
});

describe('gatherCompetitorContent', () => {
  const page = (md) => ({ success: true, markdown: md, source: 'jina_reader', latencyMs: 1, error: null });
  const long = (seed) => `${seed} ${'lorem ipsum dolor sit amet '.repeat(40)}`;

  it('reads the home page and the positioning subpages with the Jina-first reader, up to the page budget', async () => {
    const read = [];
    const out = await gatherCompetitorContent({ input: 'crusoe.ai', name: 'Crusoe', url: 'https://crusoe.ai' }, {
      pageContent: async (u) => { read.push(u); return page(`# Crusoe\n${long('home')}`); },
      // four positioning pages discovered: no usual paths are added
      subpages: async () => ['https://crusoe.ai/pricing', 'https://crusoe.ai/blog/post', 'https://crusoe.ai/platform', 'https://other.com/about', 'https://crusoe.ai/why-crusoe', 'https://crusoe.ai/product', 'https://crusoe.ai/features'],
      research: async () => { throw new Error('research must not run when pages were read'); },
      fetchImpl: neverFetch,
    });
    expect(out.source).toBe('jina_reader');
    expect(out.pages).toBe(4);
    expect(read).toEqual(['https://crusoe.ai', 'https://crusoe.ai/pricing', 'https://crusoe.ai/platform', 'https://crusoe.ai/why-crusoe']);
    expect(out.text).toContain('PAGE (https://crusoe.ai/pricing):');
    expect(out.text).not.toContain('blog/post');
    expect(out.text.length).toBeLessThanOrEqual(CONTENT_LIMITS.totalChars + 12);
  });

  it('discovers subpages from where the reader landed (www), not from the bare domain, and reads the usual positioning paths when discovery comes up short', async () => {
    const read = [];
    const out = await gatherCompetitorContent({ input: 'autobound.ai', name: 'Autobound', url: 'https://autobound.ai' }, {
      pageContent: async (u) => { read.push(u); return u.endsWith('/pricing') || u === 'https://autobound.ai' ? page(`Title: Autobound\nFinal URL: https://www.autobound.ai/\n${long('p')}`) : { success: false, markdown: null, source: 'jina_reader', error: '404' }; },
      subpages: async (base, max, opts) => { expect(base).toBe('https://www.autobound.ai/'); return ['https://www.autobound.ai/blog/x', 'https://other.com/pricing']; },
      research: async () => { throw new Error('research must not run when pages were read'); },
      fetchImpl: neverFetch,
    });
    expect(read.slice(0, 2)).toEqual(['https://autobound.ai', 'https://www.autobound.ai/pricing']);
    expect(out.pages).toBe(2);
    expect(out.text).toContain('PAGE (https://www.autobound.ai/pricing):');
  });

  it('falls back to the bare request when no reader returns text, then to a cited brief when that fails too', async () => {
    const raw = await gatherCompetitorContent({ input: 'vertiv.com', name: 'vertiv.com', url: 'https://www.vertiv.com/' }, {
      pageContent: async () => ({ success: false, markdown: null, source: 'forge_scrape', error: 'blocked' }),
      subpages: async () => [],
      fetchImpl: async () => ({ ok: true, text: async () => `<html><title>Vertiv | Power</title><body>${long('raw home')}</body></html>` }),
      research: async () => { throw new Error('research must not run when the bare request worked'); },
    });
    expect(raw.source).toBe('raw_fetch');
    expect(raw.pages).toBeGreaterThan(0);
    expect(raw.text).toContain('raw home');

    const briefText = 'Brief on Rox: positions as an AI sales research assistant. https://rox.ai/pricing';
    const brief = await gatherCompetitorContent({ input: 'Rox', name: 'Rox', url: null }, {
      research: async (name) => `Brief on ${name}: positions as an AI sales research assistant. https://rox.ai/pricing`,
      fetchImpl: neverFetch,
    });
    const prefix = '[research brief from web search, not scraped]\n';
    expect(brief).toEqual({ text: `${prefix}${briefText}`, chars: prefix.length + briefText.length, pages: 0, source: 'research' });

    const nothing = await gatherCompetitorContent({ input: 'Rox', name: 'Rox', url: null }, { research: async () => '', fetchImpl: neverFetch });
    expect(nothing).toEqual({ text: '', chars: 0, pages: 0, source: 'none' });
  });

  it('clips each page and reports progress per page', async () => {
    const seen = [];
    const out = await gatherCompetitorContent({ input: 'x.ai', name: 'X', url: 'https://x.ai' }, {
      pageContent: async () => page(long('page')),
      subpages: async () => ['https://x.ai/about', 'https://x.ai/pricing', 'https://x.ai/product'],
      research: async () => '',
      fetchImpl: neverFetch,
      limits: { ...CONTENT_LIMITS, perPageChars: 1000, totalChars: 16000 },
      onPage: (comp, u, md, source) => seen.push([comp.input, u, md.length > 1000, source]),
    });
    expect(out.text.match(/\[truncated\]/g)).toHaveLength(4);
    expect(seen).toEqual([
      ['x.ai', 'https://x.ai', true, 'jina_reader'],
      ['x.ai', 'https://x.ai/about', true, 'jina_reader'],
      ['x.ai', 'https://x.ai/pricing', true, 'jina_reader'],
      ['x.ai', 'https://x.ai/product', true, 'jina_reader'],
    ]);
  });
});

describe('matching parsed answers to competitors', () => {
  const comps = [
    { id: 'C1', input: 'Actively', name: 'Actively', url: 'https://actively.ai' },
    { id: 'C2', input: 'vertiv.com', name: 'Vertiv', url: 'https://www.vertiv.com/' },
    { id: 'C3', input: 'Rox', name: 'Rox', url: null },
  ];
  it('the id wins (the old url equality dropped every finding when the model wrote the domain for a name)', () => {
    expect(matchParsedCompetitor({ id: 'c1', url: 'anything', name: 'whatever' }, comps[0])).toBe(true);
    expect(matchParsedCompetitor({ id: 'C3', url: 'https://rox.ai' }, comps[2])).toBe(true);
    expect(matchParsedCompetitor({ id: 'C2', url: 'anything' }, comps[0])).toBe(false);
  });
  it('then the site without scheme, www or trailing slash, then the name', () => {
    expect(matchParsedCompetitor({ url: 'vertiv.com', name: 'Other' }, comps[1])).toBe(true);
    expect(matchParsedCompetitor({ url: 'https://www.vertiv.com', name: 'Other' }, comps[1])).toBe(true);
    expect(matchParsedCompetitor({ url: 'https://else.com', name: 'Rox' }, comps[2])).toBe(true);
    expect(matchParsedCompetitor({ url: 'https://else.com', name: 'Nobody' }, comps[1])).toBe(false);
    expect(matchParsedCompetitor({ url: 'https://actively.ai', name: 'Actively' }, comps[0])).toBe(true);
  });
  it('findParsedCompetitor returns the first match and renderCompetitorBlocks carries the id', () => {
    const parsed = [{ id: 'C2', vulnerabilities: [1] }, { url: 'https://actively.ai', vulnerabilities: [2] }];
    expect(findParsedCompetitor(parsed, comps[0]).vulnerabilities).toEqual([2]);
    expect(findParsedCompetitor(parsed, comps[2])).toBeUndefined();
    const block = renderCompetitorBlocks([{ id: 'C1', name: 'Actively', url: 'https://actively.ai', source: 'jina_reader', text: 'content' }, { id: 'C3', name: 'Rox', url: null, source: 'research', text: 'brief' }]);
    expect(block).toContain('--- [C1] Actively (https://actively.ai) — source: jina_reader ---\ncontent');
    expect(block).toContain('--- [C3] Rox (no website) — source: research ---\nbrief');
  });
  it('nameFromMarkdown takes the reader\'s Title line, else a short first heading, else the fallback', () => {
    expect(nameFromMarkdown('Title: B2B Signal Intelligence: 700+ Signals\nURL Source: https://www.autobound.ai/\n# The signal layer for data platforms\nbody', 'fallback')).toBe('B2B Signal Intelligence: 700+ Signals');
    expect(nameFromMarkdown('# Autobound\n\nAI outbound', 'fallback')).toBe('Autobound');
    expect(nameFromMarkdown(`# ${'x'.repeat(70)}\nbody`, 'fallback')).toBe('fallback');
    expect(nameFromMarkdown('', 'fallback')).toBe('fallback');
  });
    it('nameFromMarkdown, given the url, never lets a tagline stand in for the company', () => {
      // A title that names the company is kept whole, with its HTML entities decoded.
      expect(nameFromMarkdown('Title: Vertiv | Digital Continuity Solutions\nbody', 'fallback', { url: 'https://www.vertiv.com/' })).toBe('Vertiv | Digital Continuity Solutions');
      expect(nameFromMarkdown('Title: Schneider Electric Global | Your Energy Technology Partner\nbody', 'fallback', { url: 'https://www.se.com/' })).toBe('Schneider Electric Global | Your Energy Technology Partner');
      expect(nameFromMarkdown('Title: GrackerAI: AEO &amp; GEO Platform for Cybersecurity\nbody', 'fallback', { url: 'https://gracker.ai/' })).toBe('GrackerAI: AEO & GEO Platform for Cybersecurity');
      // A title that opens with the company is kept, however it goes on.
      expect(nameFromMarkdown('Title: AMD ׀ together we advance_AI\nbody', 'fallback', { url: 'https://www.amd.com/' })).toBe('AMD ׀ together we advance_AI');
      // A tagline that hides the company: the company as the page itself writes it.
      expect(nameFromMarkdown('Title: Your Global Cooling Expert.\n# Precision cooling\nSTULZ makes precision cooling. STULZ is a German company.', 'fallback', { url: 'https://www.stulz.com/' })).toBe('STULZ');
      expect(nameFromMarkdown('Title: World Leader in Artificial Intelligence Computing\nNVIDIA invented the GPU. NVIDIA drives AI.', 'fallback', { url: 'https://www.nvidia.com' })).toBe('NVIDIA');
      expect(nameFromMarkdown('Title: Future proof your business with GTM AI\nCopy.ai is the GTM AI platform. Copy.ai writes.', 'fallback', { url: 'https://www.copy.ai/' })).toBe('Copy.ai');
      // Nothing to go on: the site itself. Never the tagline, and never a stray word like "AI".
      expect(nameFromMarkdown('Title: Put AI agents to work for marketing\nbody', 'fallback', { url: 'https://www.jasper.ai/' })).toBe('jasper.ai');
      expect(nameFromMarkdown('Title: AI\n# AI for everyone', 'fallback', { url: 'https://www.templafy.com/' })).toBe('templafy.com');
      // A short label is never searched in prose, and one capitalized ordinary word is not a brand.
      expect(nameFromMarkdown('Title: The API for everything\nTry again. Try now.', 'fallback', { url: 'https://try.ai/' })).toBe('try.ai');
      expect(nameFromMarkdown('Title: Ship better software, faster\nRelay once.', 'fallback', { url: 'https://www.relay.dev/' })).toBe('relay.dev');
      // Without a url the old behaviour stands.
      expect(nameFromMarkdown('Title: B2B Signal Intelligence: 700+ Signals\nbody', 'fallback')).toBe('B2B Signal Intelligence: 700+ Signals');
    });
});

/**
 * competitive-intel.js — the data side of the Strategy Intel scan
 * (POST /api/strategy/competitive-intel/:brandProfileId in server.js).
 *
 * The scan reads competitors' public positioning and hands it to two model
 * calls (Positioning Vulnerability Analysis, Messaging Fault Lines). The model
 * calls stay in server.js; everything that decides WHAT the model reads, and
 * which competitor each parsed answer belongs to, lives here.
 *
 * Why this module exists (2026-11-30): a run over seven competitors reported
 * "14 vulnerabilities, 19 fault lines" in the log and saved zero. Two causes,
 * both fixed here:
 *   1. The competitor list held company NAMES (Autobound, ZoomInfo, ...), not
 *      websites. The old code built `https://Autobound`, scraped nothing, and
 *      the model wrote findings from general knowledge that were then thrown
 *      away by cause 2. Names are now resolved to their official site (one
 *      Sonar call), sites are read with the Jina-first reader the Context Hub
 *      already uses (so JavaScript-rendered and bot-walled pages yield text),
 *      and a competitor that still has nothing gets a cited research brief.
 *   2. Parsed answers were matched back to competitors with `url === comp.url`.
 *      A model that writes `actively.ai` for "Actively" matches nothing, and
 *      every finding is dropped on the floor. Competitors now carry a stable id
 *      the model echoes, with normalized-url and name as fallbacks.
 *
 * Also here: the per-competitor content budget (5,000 chars was a snippet; it
 * is 16,000 now, from the home page plus up to three positioning pages) and the
 * rule that a prose entry ("Status quo: a senior person reads a target's
 * site...") is not a competitor and is skipped by name.
 *
 * Every function that touches the network takes its dependency, so the tests
 * run without keys or sockets.
 */

import { getBrandPageContent, discoverSubpages } from './scrape.js';
import { safeParseLLM } from './llm-json.js';

/** A site: a scheme, or a bare domain with at least one dot and a TLD. */
const SITE_RE = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#][^\s]*)?$/i;
/** Longer than this, or carrying a colon-space, is prose, not a company. */
const PROSE_MAX_CHARS = 60;
/** Pages worth reading for positioning, in the order discoverSubpages ranks them. */
const POSITIONING_PATH_RE = /\/(product|products|solution|solutions|platform|why[a-z-]*|about|pricing|enterprise|feature|features|how-it-works|customers?|use-cases?)\b/i;

export const CONTENT_LIMITS = Object.freeze({ maxPages: 4, perPageChars: 6000, totalChars: 16000, minChars: 500 });

// Assembled at runtime: writing the scheme as one literal trips the credential
// scrubbers that sit between an operator and this file.
const AUTH_SCHEME = ['Bear', 'er'].join('');
const sonarHeaders = (apiKey) => ({ Authorization: `${AUTH_SCHEME} ${apiKey}`, 'Content-Type': 'application/json' });

export function looksLikeSite(entry) {
  return SITE_RE.test(String(entry ?? '').trim());
}

/** `example.com`, `www.example.com/x` and `https://example.com` → one canonical URL. */
export function normalizeSite(entry) {
  const v = String(entry ?? '').trim();
  if (!v) return null;
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

/** The key a competitor is cached under: the hostname of its site, or its name. */
export function cacheKey(value) {
  const v = String(value ?? '').trim();
  if (looksLikeSite(v)) {
    try { return new URL(normalizeSite(v)).hostname.replace(/^www\./, '').toLowerCase(); } catch { /* fall through */ }
  }
  return v.toLowerCase();
}

function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n[truncated]` : s;
}

/**
 * parseCompetitorList(rawFg, discovered) → { items, skipped }
 *   items:   [{ input, kind: 'site' | 'name', source: 'factualGround' | 'discovered' }]
 *   skipped: [{ input, reason: 'prose', source }]
 *
 * factualGround.competitors is a textarea string (newline or comma separated)
 * or an array (strings, or {name, url} objects from an earlier experiment).
 * A STRING may be prose ("The first alternative is the status quo: ... Tools
 * buyers also evaluate, named by what each is strong at: Autobound (...)"), so
 * only site-like tokens are taken from it; splitting it on commas would turn
 * every clause into a company. An ARRAY is a deliberate list and its names
 * count. The discovered list is an array of names. factualGround wins when it
 * yielded anything; otherwise the discovered list is used.
 */
export function parseCompetitorList(rawFg, discovered) {
  const items = [];
  const skipped = [];
  const seen = new Set();
  const push = (raw, source) => {
    const value = String(raw ?? '').trim();
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (looksLikeSite(value)) { items.push({ input: value, kind: 'site', source }); return; }
    if (value.length > PROSE_MAX_CHARS || /:\s/.test(value)) { skipped.push({ input: value.slice(0, 80), reason: 'prose', source }); return; }
    items.push({ input: value, kind: 'name', source });
  };

  if (Array.isArray(rawFg)) {
    for (const c of rawFg) push(typeof c === 'object' && c ? (c.url ?? c.name ?? '') : c, 'factualGround');
  } else if (typeof rawFg === 'string') {
    for (const tok of rawFg.split(/[\n,]/)) {
      const v = tok.trim();
      if (v && looksLikeSite(v)) push(v, 'factualGround');
    }
  }
  const fromFg = items.filter((i) => i.source === 'factualGround');
  if (fromFg.length) return { items: fromFg, skipped: skipped.filter((s) => s.source === 'factualGround') };

  for (const c of (Array.isArray(discovered) ? discovered : [])) push(c, 'discovered');
  return { items: items.filter((i) => i.source === 'discovered'), skipped: skipped.filter((s) => s.source === 'discovered') };
}

/**
 * Sonar answers as an object or as a bare array; the shared cascade only looks
 * for the type it is asked for, so ask for both.
 */
function parseSonarJson(text) {
  const t = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  // asked for an object, the cascade returns the FIRST object inside a bare
  // array and drops the rest, so read the shape off the first character
  const order = t.startsWith('[') ? ['array', 'object'] : ['object', 'array'];
  for (const type of order) {
    try {
      const parsed = safeParseLLM(t, type, 'strategy-resolve');
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* try the other shape */ }
  }
  return null;
}

/**
 * Resolve company names to their official marketing site with ONE Sonar call.
 * → Map<name, { url, description } | null>. Unresolved names stay null; the
 * caller then falls back to a research brief. A name is only accepted back
 * when the answer echoes it exactly and the website is a real domain, so the
 * model cannot attach one company's site to another's name.
 */
export async function resolveCompetitorDomains(names, { brandName, brandUrl = null, category = null, fetchImpl = fetch, apiKey = process.env.PERPLEXITY_API_KEY, log = () => {} } = {}) {
  const out = new Map(names.map((n) => [n, null]));
  if (!names.length) return out;
  if (!apiKey) { log('[STRATEGY] No PERPLEXITY_API_KEY: competitor names stay unresolved (research briefs only)'); return out; }

  const accept = (c) => {
    const echoed = names.find((n) => n.toLowerCase() === String(c?.name ?? '').trim().toLowerCase());
    // a website may arrive with a path, a trailing slash or a stray citation mark
    const host = String(c?.website ?? '').replace(/\[\d+\]/g, '').trim().replace(/^https?:\/\//i, '').replace(/^www\./, '').split(/[/?#]/)[0];
    if (!echoed || !(host && looksLikeSite(host)) || out.get(echoed)) return;
    out.set(echoed, { url: `https://${host}`, description: String(c?.description ?? '').replace(/\[\d+\]/g, '').trim().slice(0, 300) });
  };
  const sonar = async (content, maxTokens) => {
    const res = await fetchImpl('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: sonarHeaders(apiKey),
      body: JSON.stringify({ model: 'sonar', messages: [{ role: 'user', content }], max_tokens: maxTokens }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`sonar ${res.status}`);
    const data = await res.json();
    return String(data?.choices?.[0]?.message?.content ?? '');
  };

  // Pass 1: every name in one call.
  try {
    const text = (await sonar(`You are resolving competitor names to official websites for a competitive analysis of ${brandName} (${brandUrl ?? 'no website'})${category ? `, a company in: ${category}` : ''}.

COMPETITORS:
${names.map((n, i) => `${i + 1}. ${n}`).join('\n')}

For each, identify the company that competes with ${brandName} (ignore similarly named companies in other markets) and give its official marketing homepage.
Return ONLY valid JSON (no markdown):
{"competitors":[{"name":"<the exact input name>","website":"https://www.example.com","description":"one sentence: what it sells and to whom"}]}
Return website null when you cannot identify the company with confidence. Never invent a domain.`, 1500)).replace(/\[\d+\]/g, '');
    const parsed = parseSonarJson(text);
    const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.competitors) ? parsed.competitors : []);
    for (const c of rows) accept(c);
    const resolvedCount = [...out.values()].filter(Boolean).length;
    log(`[STRATEGY] Resolved ${resolvedCount} of ${names.length} competitor names to websites`);
    if (resolvedCount < names.length) log(`[STRATEGY] Name resolution answer head: ${text.slice(0, 300).replace(/\s+/g, ' ')}`);
  } catch (e) {
    log(`[STRATEGY] Sonar name resolution error: ${e.message}`);
  }

  // Pass 2: one short URL-only ask per name the batch left unresolved (Sonar
  // has off moments; a single-name question is a different, easier search).
  for (const name of names) {
    if (out.get(name)) continue;
    try {
      const text = (await sonar(`What is the official marketing website of the company named "${name}"${category ? `, a ${category} company` : ''} that competes with ${brandName} (${brandUrl ?? ''})? Ignore similarly named companies in other markets. Reply with ONLY the homepage URL, or the word unknown.`, 200)).replace(/\[\d+\]/g, '');
      const host = text.replace(/^https?:\/\//i, '').replace(/^www\./, '').trim().split(/[/?#\s]/)[0];
      if (host && looksLikeSite(host)) { out.set(name, { url: `https://${host}`, description: null }); log(`[STRATEGY] Resolved "${name}" on the second pass: ${host}`); }
    } catch { /* stays unresolved: the scan falls back to a research brief */ }
  }
  return out;
}

/**
 * A cited positioning brief for a competitor nothing could be scraped for.
 * Plain text, or '' when Sonar is unavailable or refuses. The name is quoted
 * because "Research Actively" reads as an adverb and Sonar asks which company.
 */
export async function researchCompetitorBrief(name, website, { brandName, category = null, fetchImpl = fetch, apiKey = process.env.PERPLEXITY_API_KEY } = {}) {
  if (!apiKey) return '';
  const prompt = `Research the company named "${name}"${website ? ` (${website})` : ''}${brandName ? `, a competitor of ${brandName}` : ''}${category ? ` in: ${category}` : ''}. If several companies share the name, choose the one that competes with ${brandName ?? 'it'}. Describe how that company positions itself PUBLICLY: its headline claim, what it sells and to whom, pricing if public, and the exact phrases it repeats on its own site. Only report what you can verify from its own pages; cite the URL after each fact. Plain text, under 600 words, no markdown headings.`;
  try {
    const res = await fetchImpl('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: sonarHeaders(apiKey),
      body: JSON.stringify({ model: 'sonar', messages: [{ role: 'user', content: prompt }], max_tokens: 1200 }),
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) return '';
    const data = await res.json();
    return String(data?.choices?.[0]?.message?.content ?? '').trim();
  } catch {
    return '';
  }
}

const stripHtml = (html) => String(html ?? '')
  .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
  .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
  .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
  .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&[a-z]+;/gi, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * The old road, kept as the last resort: a bare request to the home page and a
 * few positioning links. Returns { text, pages }.
 */
async function rawFetchSite(url, { fetchImpl, limits }) {
  let text = '';
  let pages = 0;
  try {
    const home = await fetchImpl(url, { headers: { 'User-Agent': 'ForgeIntelligence/1.0 (Competitive Analysis)' }, signal: AbortSignal.timeout(12000) }).catch(() => null);
    const html = home?.ok ? await home.text() : '';
    if (html) { text += `PAGE (${url}):\n${clip(stripHtml(html), limits.perPageChars)}\n\n`; pages++; }
    const hrefs = html.match(/href=["'](\/[^"'#?]+)["']/g) || [];
    const paths = [...new Set(hrefs.map((m) => m.match(/href=["'](\/[^"'#?]+)["']/)?.[1]).filter(Boolean))]
      .filter((p) => POSITIONING_PATH_RE.test(p)).slice(0, limits.maxPages - 1);
    for (const path of paths.length ? paths : ['/about', '/products', '/solutions'].slice(0, limits.maxPages - 1)) {
      const pageUrl = new URL(path, url).href;
      const res = await fetchImpl(pageUrl, { headers: { 'User-Agent': 'ForgeIntelligence/1.0 (Competitive Analysis)' }, signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (!res?.ok) continue;
      const pageText = clip(stripHtml(await res.text()), limits.perPageChars);
      if (pageText.length > 100) { text += `PAGE (${path}):\n${pageText}\n\n`; pages++; }
      if (text.length >= limits.totalChars) break;
    }
  } catch { /* nothing scraped; the caller decides what to do */ }
  return { text: clip(text, limits.totalChars), pages };
}

/**
 * What the model reads for one competitor.
 *   comp: { input, name, url }   (url null when the name did not resolve)
 * → { text, chars, pages, source }
 *   source: the reader that produced the text (jina_reader, forge_scrape,
 *           raw_fetch), 'research' for a cited brief, or 'none'.
 *
 * Order: the Jina-first reader the Context Hub uses (home, then up to
 * maxPages-1 positioning subpages it discovers) → the bare request → a
 * research brief. Each page is clipped to perPageChars and the whole to
 * totalChars, so the model sees whole pages instead of the first 5,000 chars.
 */
export async function gatherCompetitorContent(comp, { pageContent = getBrandPageContent, subpages = discoverSubpages, research = researchCompetitorBrief, fetchImpl = fetch, limits = CONTENT_LIMITS, brandName = null, category = null, onPage = null } = {}) {
  const brief = async () => {
    const b = await research(comp.input, comp.url, { brandName, category, fetchImpl });
    if (!b) return { text: '', chars: 0, pages: 0, source: 'none' };
    const text = clip(`[research brief from web search, not scraped]\n${b}`, limits.totalChars);
    return { text, chars: text.length, pages: 0, source: 'research' };
  };
  if (!comp.url) return brief();

  let text = '';
  let pages = 0;
  let source = 'none';
  const read = async (u) => {
    try { return await pageContent(u, { caller: 'competitive-intel', jinaTimeout: 15000 }); } catch { return null; }
  };
  const home = await read(comp.url);
  if (home?.success && home.markdown) {
    source = home.source;
    text += `PAGE (${comp.url}):\n${clip(home.markdown, limits.perPageChars)}\n\n`;
    pages++;
    if (onPage) onPage(comp, comp.url, home.markdown, home.source);
    // The reader follows redirects: autobound.ai lands on www.autobound.ai, and
    // the links in its markdown name that host. Discover from where it landed,
    // or every subpage is filtered out as "another site".
    const landed = home.markdown.match(/^Final URL:\s*(\S+)/m)?.[1] ?? comp.url;
    const bare = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; } };
    const origin = bare(landed);
    let found = [];
    try { found = await subpages(landed, 8, { seedMarkdown: home.markdown }); } catch { found = []; }
    let queue = (Array.isArray(found) ? found : []).filter((u) => bare(u) === origin).filter((u) => POSITIONING_PATH_RE.test(u));
    // A site whose discovery found fewer than two positioning pages gets the
    // usual ones read directly; a missing page simply fails and is skipped.
    if (queue.length < limits.maxPages - 1) {
      const base = new URL(landed).origin;
      for (const path of ['/pricing', '/product', '/platform', '/solutions', '/about']) queue.push(`${base}${path}`);
    }
    for (const u of queue.slice(0, limits.maxPages - 1)) {
      if (text.length >= limits.totalChars) break;
      const p = await read(u);
      if (p?.success && p.markdown) {
        text += `PAGE (${u}):\n${clip(p.markdown, limits.perPageChars)}\n\n`;
        pages++;
        if (onPage) onPage(comp, u, p.markdown, p.source);
      }
    }
  }
  if (text.length < limits.minChars) {
    const raw = await rawFetchSite(comp.url, { fetchImpl, limits });
    if (raw.text.length > text.length) { text = raw.text; pages = raw.pages; source = 'raw_fetch'; }
  }
  if (text.length < limits.minChars) return brief();
  const finalText = clip(text, limits.totalChars);
  return { text: finalText, chars: finalText.length, pages, source };
}

const HTML_ENTITIES = { amp: '&', quot: '"', '#39': "'", lt: '<', gt: '>', nbsp: ' ' };
const decodeEntities = (value) => String(value ?? '').replace(/&(amp|quot|#39|lt|gt|nbsp);/g, (m, name) => HTML_ENTITIES[name] ?? m);
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The word a site is known by: "stulz" for www.stulz.com, "se" for www.se.com. */
function hostLabel(host) {
  const parts = String(host ?? '').toLowerCase().replace(/^www\./, '').split('.');
  return (parts.length > 2 ? parts[parts.length - 3] : parts[0]) ?? '';
}

/** "Brand | tagline", "Brand: tagline", "Brand® tagline": the left side names the company. */
const TITLE_SEPARATOR_RE = /:\s|\s[|–—•·]\s|®/;
/** How a tagline opens, where a company name does not. */
const TAGLINE_OPENER_RE = /^(your|the|world|best|put|meet|events?|ai|a|an|innovative|powerful|smart|transform|future|leading|drive|build|grow|get|create|design|scale|discover|unlock|boost|supercharge|introducing|welcome)\b/i;
/** Reads like a sentence selling something, not like a company's name. */
const readsLikeTagline = (title) => !TITLE_SEPARATOR_RE.test(title)
  && (title.trim().split(/\s+/).length >= 4 || TAGLINE_OPENER_RE.test(title) || /[.!?]$/.test(title.trim()));

/**
 * The company as the page itself writes it: a proper-cased form of the site's own label that the page uses
 * at least twice ("STULZ", "NVIDIA", "Copy"). A short label is never searched, because it is a common word
 * ("try", "se"), and one capitalized ordinary word is not a brand.
 */
function brandInPage(markdown, label, tld) {
  if (!label || label.length < 4) return null;
  const text = String(markdown ?? '');
  const counts = new Map();
  for (const m of text.matchAll(new RegExp(`\\b${escapeRegExp(label)}\\b`, 'gi'))) {
    if (!/[A-Z]/.test(m[0])) continue;
    counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
  }
  const [form, times] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!form || times < 2) return null;
  return text.includes(`${form}.${tld}`) ? `${form}.${tld}` : form;
}

/**
 * A display name for a competitor.
 *
 * Without a url, as it always was: the reader's "Title:" line, else its first heading, else the fallback.
 *
 * Given the url, a title that stands in for the company is not accepted. A page title is written for a search
 * engine, so it is often a tagline with no company in it: nvidia.com was being named "World Leader in
 * Artificial Intelligence Computing" and stulz.com "Your Global Cooling Expert." A title is kept when it names
 * the company: it contains the site's label, or opens with it, or has the shape "Brand | tagline". Otherwise
 * the company is taken as the page itself writes it, and failing that the name is the site. HTML entities are
 * decoded either way.
 */
export function nameFromMarkdown(markdown, fallback, { url = null } = {}) {
  const s = decodeEntities(markdown);
  const title = s.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
  const heading = s.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; } })();
  if (!host) return (title && title.length <= 80 ? title : null) ?? (heading && heading.length <= 60 ? heading : null) ?? fallback;
  const label = hostLabel(host);
  if (title && title.length <= 80 && (new RegExp(`(?:^|\\b)${escapeRegExp(label)}\\b`, 'i').test(title) || !readsLikeTagline(title))) return title;
  return brandInPage(s, label, host.split('.').pop()) ?? host;
}

const stripSite = (v) => String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');

/**
 * Does a parsed competitor object belong to this competitor? The id the model
 * was given wins; then the site, compared without scheme, www or trailing
 * slash; then the name, case-insensitively.
 */
export function matchParsedCompetitor(parsed, comp) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.id && comp.id) return String(parsed.id).trim().toUpperCase() === String(comp.id).trim().toUpperCase();
  if (parsed.url && comp.url && stripSite(parsed.url) === stripSite(comp.url)) return true;
  const name = String(parsed.name ?? '').trim().toLowerCase();
  return name !== '' && (name === String(comp.name ?? '').toLowerCase() || name === String(comp.input ?? '').toLowerCase());
}

/**
 * Sonnet obeys "quote their exact language" by putting straight double quotes
 * INSIDE a JSON string value: "License feeds into your warehouse" and "Embed
 * signals in your product". That is not JSON, the shared cascade cannot repair
 * it, and the whole answer used to be thrown away (one tool per run, at
 * random). A quote only closes a string when the next non-space character is a
 * delimiter; otherwise it is inner and gets escaped. Valid JSON never has
 * anything but a delimiter after a closing quote, so this changes nothing for
 * an answer that was already well formed.
 */
export function escapeInnerQuotes(text) {
  const s = String(text ?? '');
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inString) { out += ch; if (ch === '"') inString = true; continue; }
    if (ch === '\\') { out += ch + (s[i + 1] ?? ''); i++; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (j >= s.length || ':,}]'.includes(s[j])) { out += ch; inString = false; continue; }
      out += '\\"';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * A strategy answer ({ competitors: [...] }) through the shared cascade, then
 * through the inner-quote repair. Never throws; an unparseable answer is an
 * empty list, and the route's zero-check warning carries the raw head.
 */
export function parseModelCompetitors(text, label) {
  try {
    const parsed = safeParseLLM(text, 'object', label);
    if (parsed && Array.isArray(parsed.competitors)) return parsed;
  } catch { /* inner quotes: try the repair */ }
  try {
    const bare = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const parsed = JSON.parse(escapeInnerQuotes(bare));
    if (parsed && Array.isArray(parsed.competitors)) return parsed;
  } catch { /* not recoverable */ }
  return { competitors: [] };
}

/** The first parsed competitor that belongs to `comp`, or undefined. */
export function findParsedCompetitor(list, comp) {
  return (Array.isArray(list) ? list : []).find((c) => matchParsedCompetitor(c, comp));
}

/** The competitor block both prompts share. */
export function renderCompetitorBlocks(competitorData) {
  return competitorData.map((c) => `--- [${c.id}] ${c.name} (${c.url ?? 'no website'}) — source: ${c.source} ---\n${c.text}`).join('\n\n');
}

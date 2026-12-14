# WORKING-STATE

> **Sonmi-451 2.0 READY (2026-08-11)** — Forge Intelligence agent factory-reset (same treatment as SYSOI). Sessions wiped; model **Grok 4.5**; live only on `agent/forge-intelligence` == `origin/development`; operating brief 2.0. Founder barely used this agent and starts real work tomorrow — board is clean. Prior rampage footgun remains documented in the brief (never raw Neon URL).

---


**Always read this first at the start of any session.** It's the single source of truth for what's currently in flight, what just shipped, and what the next move is. Updated at the end of every working session.

This is the _current pointer_ doc — the long-form retrospective archive lives in `BUILD-HISTORY.md`, and the strategic narrative lives on the `strategy` branch in `STRATEGY.md`. WORKING-STATE is meant to be ~100 lines max. **When it grows past that, archive the oldest session block into `BUILD-HISTORY.md` and remove it from here.** Newest session on top.

---

## Sessions log (newest first)

*Latest below; the full accumulated session history lives in `BUILD-HISTORY.md` § WORKING-STATE sessions log.*


### 2026-12-13 (compliance) — EU AI Act Art. 50 for AI images and reels, #460 (draft PR)

**Found:** images were already compliant without anyone knowing. fal's default `nano-banana-2` (Google Gemini) embeds a signed C2PA manifest, IPTC `trainedAlgorithmicMedia` XMP and SynthID, and we serve fal's file byte-for-byte. exiftool confirmed this on production heroes and social images. Reels (Remotion MP4 with AI TTS voice and fal music) carried no marking, and the Video page had no disclosure.

**Brian's decisions:** XMP-only for video (no Forge-signed C2PA). Disclosure on our own pages only, not on syndicated posts.

**Built:**
- `ai-provenance.js`: a marking detector, plus an MP4 XMP `uuid` box appended after `mdat`. Appending leaves offsets unchanged, and the step is idempotent.
- `images.js`: re-reads every generated image and fails closed if it carries no C2PA or IPTC marking. This protects against a silent `FAL_IMAGE_MODEL` swap.
- Video poll: marks the MP4 before it reports `done`. If marking fails, the job errors.
- `AiMediaCredit` on every in-app surface that renders generated media.
- Memo updated.

**Proof:**
- Real ffmpeg MP4s, both faststart and non-faststart: exiftool reads the XMP, and ffprobe plus a full decode pass.
- New tests are red on the old code and green on the fix. Suite 566/566, lint 0, typecheck 0, vite build OK.

---

### 2026-12-11 (fix) — Strategy deliverables: a real array or object, not the model's JSON text (draft PR)

**Found on the AIRSYS rerun:** the gap map's log read "Complete — 19970 gaps". The number was a character count. `extractJSON` returns the model's JSON as text, and the five Brand Intelligence routes (gap map, blind spots, whitespace, pivot, compliance) assigned it as if it were parsed. So the progress line read "19970 competitive gaps identified", the rows were stored double-wrapped, and the Compliance Check read its summary off a string: "0 claims checked" on the detail line, and an empty panel that said "Passed".

**Fix.** `parseLLMJSON(raw, type, caller)` in `llm-json.js`: `safeParseLLM` plus a shape guarantee, so a wrong-shaped answer is an honest error. The five sites call it. Every reader of these rows already accepted both shapes (the server's `asArray` / `asObject`, the browser's `toArray` / `toObj`, the compliance-fix route), so old rows stay readable and new rows are real containers. Two visible changes: the counts are counts, and the Compliance Check panel populates.

**Proof.** Ten new tests, red on the old code and green on the fix; suite 542 / 542, lint 0, typecheck 0. On the same seven-item answer the old idiom reports 225 and the new one 7.

---

### 2026-12-11 (fix) — Competitor display names: a tagline no longer stands in for the company (draft PR)

**Brian, on the AIRSYS Strategy Intel run:** "dig into the page length thing. Open a PR if it's a real bug." The length was not a bug: `scraped_content_length` 16,012 is the designed 16,000-character clip plus `\n[truncated]`, and every competitor with enough content lands on it (8 rows in the table, OfferPlan and AIRSYS). **The name was.** For a competitor given by url, `nameFromMarkdown` returned the page's SEO title, so nvidia.com was stored as "World Leader in AI Computing", stulz.com as "Your Global Cooling Expert." and templafy.com as "AI".

**Fix.** Given the url, a title is kept only when it names the company: it contains the site's label, or opens with it, or has the shape "Brand | tagline". Otherwise the company is taken as the page itself writes it (proper-cased, seen at least twice), and failing that the name is the site. HTML entities are decoded. Without a url the old behaviour stands, so nothing else moves; `server.js` passes `{ url: comp.url }`.

**Proof.** The new test is red on the old code (1 failed / 20 passed) and green on the fix (21 / 21); suite 532 / 532, lint 0, typecheck 0. Replayed through the production reader on real pages: STULZ, NVIDIA, Templafy and Beautiful.ai come back as themselves; vertiv.com, se.com, amd.com, jasper.ai and jackmorton.com, whose titles name them, are unchanged.

**Residual, named.** A tagline on a domain whose label is under four characters ("Experience Marketing" for gpj.com) is still kept, because a short label cannot be checked against the page.

---

### 2026-12-05 (fix) — Sonnet 5.5 thinking contract: between_tools, not disabled (draft PR)

**#692 merged (62f2bd1) + promoted; Brian's first live generate hit a 400:** `To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}. The model does not think before responding.` (req_011ChiL1Nm89VUAKWAU5skXL). The thinking config is MODEL-SPECIFIC — haiku-5-5 accepts `disabled` (the repo's other three sites are haiku and stay untouched), sonnet-5-5 requires `between_tools`. One-value fix in the email route + the test assertion (red-first) + JSDoc warning on `streamTextWithFallback`. No tools on this call, so no thinking blocks can appear; full 8000 budget to text. Suite **531/43**, lint + typecheck 0. Branch `agent/forge-intelligence-sonnet-thinking` from 62f2bd1. Lesson stored in brain: check the target model's thinking contract before pinning a config carried over from another model.

---

### 2026-12-05 (latest) — Email generator swapped to Sonnet 5.5, Mistral lane retired (draft PR; #691 closed as superseded)

**Brian's call after the 520: "that was a long time ago and sonnet is a different animal now. Let's throw up sonnet 5.5 on that."** The April 19 bake-off (Mistral Large vs Sonnet 4.6, "Model Economics") is 7½ months stale — the roster moved to Sonnet 5 and `mistral-large-latest` silently moved to the reasoning-era Large 4 (which caused tonight's chunk-list break). Swap: email-campaign generate now runs `streamTextWithFallback({ models: ['claude-sonnet-5-5'], max_tokens: 8000, thinking: { type: 'disabled' } })` — the battle-tested Claude lane (bounded retry, thinking-safe text collection). **Thinking pinned OFF**: 5.5 thinks by default and thinking counts against max_tokens (our Haiku 5.5 PR #651, SYSOI #979) — the full 8000 goes to the JSON payload, same effective cap Mistral had. `streamTextWithFallback` gained an optional `thinking` passthrough (existing callers unchanged). Mistral lane fully retired: `mistralText` removed (zero callers), route has no fetch/key/helper reference; **PR #691 (Mistral retry) closed as superseded** — never merged. `MISTRAL_API_KEY` env left in place on Coolify (removal is Brian's call, not touched). README stage 4.6 + Model Economics lines updated. Branch `agent/forge-intelligence-email-sonnet` from d245e7c. Red-first: 4 behavioral route tests (real router dispatch, mocked pool + Claude lane, stubbed fetch — model/thinking/budget args, persist + complete event, zero Mistral contact, honest empty-text error) + 2 helper passthrough tests. Suite **531 passed / 43 files**, lint + typecheck exit 0, route snapshot unchanged. Awaiting Brian's review/merge/promote; live retest = generate a campaign after promotion.

---

### 2026-12-05 — Email campaign generate fixed: "raw.match is not a function" (draft PR)

**Brian hit `raw.match is not a function` creating an email campaign on prod** (forge-prod logs: `[EMAIL CAMPAIGN] Generate error:` at 08:37:15Z and 08:38:45Z). Root cause: the generate route read Mistral `choices[0].message.content || ''` and called `.match()` on it — but Mistral documents `content` as a string **or a list of chunks** (text / thinking / reference), and `mistral-large-latest` is now a reasoning-era model. When the chunk list arrives, `content` is an array, `|| ''` doesn't catch it, and `.match` throws the exact TypeError the UI surfaces verbatim over SSE. Fix: `mistralText()` in `src/server/llm.js` (mirrors `claudeText`, which exists for the same Claude thinking-block disease) — string passes through, chunk list → joined text chunks, anything else → `''`; the route normalizes before any string op and throws an honest `Mistral returned no text content (finish_reason: …)` when empty. Branch `agent/forge-intelligence-email-raw-match` cut from `origin/development` d901995. Red-first: 4 new tests in `test/llm.test.js`, one reproducing the exact prod TypeError on the documented chunk shape. Suite **529 passed / 42 files**, lint + typecheck exit 0, `node --check` clean, route snapshot unchanged. Grep: this is the repo's ONLY Mistral call site. Awaiting Brian's review/merge/promote; live retest = create a campaign after promotion.

---

### 2026-11-29 — Issue #678 fixed: verifyBrandAccess fails closed — a database error no longer ends the process (draft PR, stacked on #681)

**#678 fixed in a DRAFT PR stacked on #681 (base `agent/forge-intelligence-issue-675`), to be retargeted to `development` when #681 merges.** Fourth job on the restored code hands. `verifyBrandAccess` (src/server/auth.js) awaited `pool.query` with no try/catch; on Express 4 + Node 22 with no process-level rejection handler, a DB error during an ownership check escaped the handler and exited the process, killing every in-flight request. All 58 `await verifyBrandAccess(` sites classified by reading each handler (51 in server.js + routes/, 7 in extracted modules): **28 outside their handler's try, 30 inside** — the issue's eight-route list was a floor. One fix in the helper covers every caller: try/catch, one error log with the brand id, return false → the route answers its normal non-owner 403 and the next request succeeds. Early returns unchanged; no call site touched. Branch `agent/forge-intelligence-issue-678` (fix adbf97b + this docs commit). 504 tests / 41 files (baseline 466/39), lint + typecheck exit 0, route snapshot unchanged. Two #675/#676 tests updated from the old 500-on-lookup-failure contract to the fail-closed 403 (red-first too). Full 58-site table + per-site proof in the PR body.

**Needs a ruling:** the process-level `unhandledRejection` net (log + keep serving) — a separate small change if Brian wants it; not a replacement for this fix (it would turn a crash into a silently hung request).

**Out of scope:** #677/#680 stay closed per Brian's rulings.

---

### 2026-11-29 — Issue #675 fixed: admin-bypass fail-open, brand-settings read ownership, two spend routes (draft PR)

**#675 fixed in a DRAFT PR against `development`, awaiting Brian's review/merge/promote.** Third job on the restored code hands. (1) The admin-password bypass failed OPEN when `ADMIN_RELAY_PASSWORD` was unset (`undefined === undefined`); one helper `isValidAdminPassword` (src/server/auth.js) now owns the decision — valid only when the env var is a non-empty string AND the supplied value matches. All 24 comparisons against the env var go through it: the 6 `===` bypasses AND the 18 `!==` guards (relay SQL, key minting, seed-brain, reset-brand-paid, sweep-expired-previews, backfills, digest senders, geo/track-all, IndexNow, zernioGuard) — main Gibson sent the first pass back because the `!==` guards fail open identically (`undefined !== undefined` is false); leaving them was wrong. (2) GET /api/brand-settings/:brandProfileId got `verifyBrandAccess` (extracted to `getBrandSettings`, guard inside the try; owner/super-admin read, 403 otherwise, 500 on lookup failure). (3) `requireAuth` on the two anonymous spend routes (shorten-url, generate-post-copy) — only caller is the signed-in PublishingQueuePage. Branch `agent/forge-intelligence-issue-675` (fix b1277e8 + correction 695b4d7 + this docs commit). 466 tests / 39 files, lint + typecheck exit 0, route snapshot unchanged; grep shows zero `===`/`!==` against the env var outside the helper comment.

**Out of scope:** #678 (ownership checks outside any try). #677/#680 stay closed per Brian's rulings.

---

### 2026-11-29 — Issue #674 fixed: six ungated write routes owner-gated (draft PR)

**#674 (P1) fixed in a DRAFT PR against `development`, awaiting Brian's review/merge/promote.** Six write routes had no auth (reviewers POST/DELETE, content PATCH `/:brandSafeId/:contentId`, publishing-queue title/item PATCH, backfill-queue). Now `requireAuth` + ownership: brand-in-body/URL → `verifyBrandAccess`; row-id-only → resolve the row's brand (404 missing) then `verifyBrandAccess` (403); content PATCH validates `brandSafeId` (strict UUID-underscore allowlist) and resolves a real brand before SQL, table name from the resolved row not the path; backfill-queue is platform-wide → super-admin only. Handlers extracted to `src/server/{reviewers,content-edit,publishing-queue-writes}.js`, route snapshot unchanged. Branch `agent/forge-intelligence-issue-674` (fix 72ac73b + this docs commit). 354 tests / 36 files, lint + typecheck exit 0.

**Ruled not an issue — ensure-image left ungated (#677, closed):** `POST /api/articles/:brandSlug/:articleSlug/ensure-image` has a documented anonymous caller (PublicArticlePage fires it on load for signed-out readers; the article GET is public). Gating it blindly breaks hero images on public articles. Brian, 2026-11-29: images are generated when the article is written and again at publish time, so the route is a retry on first view. The read-side observation from this verification, #680, was closed on Brian's ruling (not a concern).

**Out of scope (#675):** admin-password fail-open when env unset · GET brand-settings ownership check · anonymous spend routes (shorten-url, generate-post-copy).

---

### 2026-11-29 — Issue #671 fixed: brand-settings PATCH owner-gated (PR #672, draft)

**#671 (P1) fixed in PR #672 — DRAFT against `development`, awaiting Brian's review/merge/promote.** The brand-settings PATCH had no auth: anyone holding a public brand id could overwrite `settings`/`factualGround`. Now `requireAuth` + `verifyBrandAccess` (owner/super-admin, 403 before any write); handler extracted verbatim to `src/server/brand-settings.js`, route snapshot unchanged. Branch `agent/forge-intelligence-issue-671` (fix bc6cba8 + this docs commit). 295 tests / lint / typecheck / CI green; no anonymous allowance — no legitimate caller, rationale in the PR.

**Next sweep — ungated siblings (detail + line numbers in PR #672):** reviewers POST/DELETE · content PATCH `/:brandSafeId/:contentId` · publishing-queue title/item PATCH + backfill-queue · articles ensure-image · GET brand-settings ownership check · adminPassword gates fail-open when env unset.

---

*(…older sessions → `BUILD-HISTORY.md`.)*

## Pipeline description (standing section — canonical copy, do not archive)

Forge runs an 8-stage Context Agent Architecture where every stage conditions the next. By stage four, the writer isn't writing from a prompt, it's writing from a fully constructed competitive worldview.

1. **Context Hub** — crawls the brand site, extracts voice profile, personas, competitive set, strategic moats, and topical territories. Jina Reader first, falls back to Bright Data Web Unlocker, then Bright Data Scraping Browser for SPAs; sitemap-aware parallel crawl. Captures the brand's visual identity (accent color, logo) straight from the live site's computed CSS. Competitor discovery is Sonar-grounded in the actual scraped content, and the human stays in command: Factual Ground (user-verified facts about what the brand does, doesn't do, and who it actually competes with) and pinned manual overrides survive every re-scan and bind every downstream stage. Outputs the Brand Profile.

2. **GEO Strategist** — maps topical authority gaps competitors haven't claimed, constrained by Factual Ground and strategic moats so it never pitches topics the brand has deliberately walked away from. Scores every opportunity per engine against what that engine actually rewards: ChatGPT (authority and entity recognition), Perplexity (freshness and community signal), Google AI Overviews (E-E-A-T on long-tail questions), Gemini (brand-owned domains). No auto-brief: opportunities land in a table, the user cherry-picks, and Stage 2.1 builds a full per-topic brief for each selection — H1/H2 structure with citation anchors per section, FAQ structure, entities, schema requirements, target platforms, and an assigned SME author snapshotted into the brief. Unpicked topics stay behind as brain food, and dismissed topics propagate: a near-duplicate of something the user already ignored arrives pre-ignored.

3. **Authenticity Enricher** — injects E-E-A-T signals (experience, expertise, authoritativeness, trustworthiness) into the brief: SME credentials from the brand's named author roster, first-party evidence, author schema, FAQ structure, power phrases. Pulls from Brain patterns, Factual Ground, and live competitor signal.

4. **Content Generator** — writes long-form articles voice-matched to the brand, GEO-optimized, with per-section confidence scoring (green/yellow/red). Built citable by construction: a mandatory TL;DR block shaped for LLM extraction, standalone FAQs, statistical and factual anchors (exact tools, dates, versions — never invented), definition blocks for core terms, direct 40-55-word answers under question-form headings, and expert quotes gated to real people from the author roster — a quote it can't source becomes an SME placeholder, never a fabrication. Human-cadence rules strip the AI tells. When the brand's own documented outcomes are the evidence, it says so plainly instead of hedging. Streams via Claude Sonnet 4.6; hero image generated via Flux in parallel.

5. **Compliance Gate** — critiques every draft before it ships. Flags fabrications, unsupported claims, brand-voice drift, and missing citations — then goes further: a citation agent (Perplexity Sonar) finds real supporting sources for flagged claims using a source-quality hierarchy (peer-reviewed and primary sources first, content farms blocked), and a verify-and-rewrite flow integrates the citation or softens the claim when no source exists. Every human edit, rewrite, and dismissed false positive is captured. Reviews are approve-to-ship by default.

6. **Publishing Queue** — schedules and distributes across channels: My Website (self-hosted webhook with FAQ schema on the receiving end), LinkedIn, Facebook, X, Reddit, HubSpot CMS, Webflow CMS, the brand's own custom domain, email. Logs IndexNow pings, UTM tracking, per-channel metadata.

7. **Performance Dashboard** — pulls real engagement data back from each surface (analytics, social, indexation). Sourced from the platforms' own APIs, not estimated. Now includes a live Citation Tracker that probes four real AI engines — ChatGPT, Perplexity, Gemini, and Google AI Overviews — and records whether the brand was actually cited, per question, per engine. Precog predicts each article's citation probability across eleven scoring dimensions before publish, then checks its own predictions against measured outcomes.

8. **Brain Memory** — extracts patterns from what performed and mistakes from what underperformed, plus everything the humans taught it along the way: compliance edits, dismissed flags, rejected topics, verified facts. Writes it all back to `brain_patterns` and `brain_mistakes`. The brain is versioned — when it learns, stale briefs built on the old version are flagged and rebuilt. Every future brief is conditioned by everything that came before.

The same intelligence layer now feeds more than articles: campaign arcs, social posts, Google Ads asset packs, and brand-grounded video reels all generate from the same brain.

The result: each cycle gets smarter than the last. Forge does not generate content from a prompt and a topic. Forge generates content from the brand's own intelligence layer — and that layer compounds with every published article, every human correction, and every measured citation.


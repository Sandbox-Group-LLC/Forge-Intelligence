// LLM client + prompt helpers, extracted from server.js during the decomposition.
// `anthropic` is the shared Claude client (20-minute timeout for long-form
// generations). dateContext anchors prompts to "today" so models don't drift to
// their training-cutoff year.
import Anthropic from '@anthropic-ai/sdk';

export const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 1200000 }); // 20min

// Opus 5.5 / Fable always think: content[0] can be a thinking block with no
// `.text`. Collect every text block instead of assuming position 0 is prose.
export function claudeText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

// Mistral chat completions return message.content as a plain string OR a list
// of chunks (text / thinking / reference) — reasoning-era models interleave
// them. The email-campaign generator called `.match()` on the raw value and
// died with "raw.match is not a function" when the list arrived (prod
// 2026-12-05). Collect the text chunks; always hand back a string.
export function mistralText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  const blocks = Array.isArray(content) ? content : [];
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

export function dateContext() {
  const now = new Date();
  const formatted = now.toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    timeZone: 'America/Los_Angeles'
  });
  const isoDate = now.toISOString().slice(0, 10);
  const year = now.getFullYear();
  return `TODAY IS ${formatted} (ISO: ${isoDate}). The current year is ${year}. ` +
    `When you reference dates, time periods, or 'recent' events, anchor them to this date — ` +
    `do not assume an earlier year. If you write phrases like 'in ${year - 1}' or 'this year', ` +
    `they must be accurate against ${year}, not your training cutoff.`;
}

// ── Model roster + resilient streaming ───────────────────────────────────────
// Article writer runs Sonnet 5 primary, prior-gen Sonnet 4.6 as the fallback —
// mirrors the OpenClaw primary→fallback pattern. Ordered: try index 0 first.
export const ARTICLE_WRITER_MODELS = ['claude-sonnet-5', 'claude-sonnet-4-6'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Transient = capacity/infra, safe to retry or fall back. A 529 overloaded_error
// (the failure seen 2026-07-28) lands here; a 4xx request error does NOT — that's
// our bug, not Anthropic's load, so we fail fast instead of masking it.
function isTransientLLMError(err) {
  const type = err?.error?.type || err?.type;
  if (type === 'overloaded_error') return true;
  const status = err?.status ?? err?.statusCode;
  if (typeof status === 'number') return status === 429 || status === 529 || (status >= 500 && status < 600);
  return /Connection|Timeout|ECONNRESET|socket hang up/i.test(err?.name || err?.message || '');
}

/**
 * Stream a Claude completion across an ordered model list with bounded retry.
 *
 * @param {string[]} models   Tried in order (e.g. ARTICLE_WRITER_MODELS).
 * @param {function} onText   Called with each streamed text delta.
 * @returns {Promise<{text:string, model:string}>} full text + the model that produced it.
 *
 * Fallback safety: we only retry or advance to the next model while ZERO text has
 * been emitted for the current attempt. Once real content has streamed to the
 * caller we re-throw on failure rather than splice a second model's output into
 * the same response. Overload errors strike at stream-open (0 emitted), so the
 * common case falls back cleanly and invisibly.
 */
export async function streamTextWithFallback({
  models, max_tokens, system, messages,
  onText = () => {}, log = () => {}, client = anthropic, attemptsPerModel = 2,
}) {
  let lastErr;
  for (let m = 0; m < models.length; m++) {
    const model = models[m];
    for (let attempt = 1; attempt <= attemptsPerModel; attempt++) {
      let emitted = 0;
      try {
        const stream = await client.messages.stream({ model, max_tokens, system, messages });
        let fullText = '';
        let stopReason = null;
        const usage = { input_tokens: 0, output_tokens: 0 };
        for await (const chunk of stream) {
          if (chunk.type === 'message_start') {
            usage.input_tokens = chunk.message?.usage?.input_tokens ?? usage.input_tokens;
            usage.output_tokens = chunk.message?.usage?.output_tokens ?? usage.output_tokens;
          } else if (chunk.type === 'message_delta') {
            if (chunk.usage?.output_tokens != null) usage.output_tokens = chunk.usage.output_tokens; // cumulative
            if (chunk.delta?.stop_reason) stopReason = chunk.delta.stop_reason; // 'end_turn' | 'max_tokens' | …
          } else if (chunk.type === 'content_block_delta' && chunk.delta?.type === 'text_delta') {
            fullText += chunk.delta.text;
            emitted += chunk.delta.text.length;
            onText(chunk.delta.text);
          }
        }
        if (m > 0 || attempt > 1) log(`[LLM] recovered on ${model} (model #${m + 1}, attempt ${attempt})`);
        return { text: fullText, model, usage, stopReason };
      } catch (err) {
        lastErr = err;
        if (emitted > 0) throw err;                 // content already streamed — no safe swap
        if (!isTransientLLMError(err)) throw err;    // real error — surface it
        const moreOnThisModel = attempt < attemptsPerModel;
        const moreModels = m < models.length - 1;
        if (!moreOnThisModel && !moreModels) throw err;
        const label = err?.error?.type || err?.status || err?.name || 'transient';
        if (moreOnThisModel) {
          const backoffMs = 400 * 2 ** (attempt - 1); // 400ms, 800ms, …
          log(`[LLM] ${model} ${label}; retry ${attempt + 1}/${attemptsPerModel} in ${backoffMs}ms`);
          await sleep(backoffMs);
        } else {
          log(`[LLM] ${model} ${label} after ${attemptsPerModel} attempts; falling back to ${models[m + 1]}`);
        }
      }
    }
  }
  throw lastErr;
}

// ── OpenAI lane (Terra) ──────────────────────────────────────────────────────
// Streaming chat.completions for OpenAI-hosted generation models (gpt-6.1-terra).
// Two reasoning-era gotchas, verified live 2026-10-31 against the real social-gen
// system prompt:
//   1. gpt-6.1-terra REJECTS Anthropic-style `max_tokens` (HTTP 400
//      "Use 'max_completion_tokens' instead"). Cap goes in max_completion_tokens.
//   2. Reasoning is ON by default and reasoning tokens count against the
//      completion budget — the same disease that made Sonnet 5 thinking eat
//      max_tokens 4000 and starve the text to zero (prod 2026-10-31). Callers
//      that don't want hidden burn pin reasoning_effort: 'none' (measured:
//      0 reasoning tokens vs 1221 left on default, ~2.5x faster end-to-end).
// Stream deltas: text rides delta.content (string, sometimes null — only append
// non-empty strings); delta.refusal carries a refusal if one is issued; usage
// arrives on the final chunk when stream_options.include_usage is set.
export async function streamOpenAIChat({
  model, max_completion_tokens, reasoning_effort, system, messages,
  onText = () => {}, timeoutMs = 120000,
}) {
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not configured');
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_completion_tokens,
      ...(reasoning_effort ? { reasoning_effort } : {}),
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...messages,
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`openai ${model} ${res.status}: ${detail.slice(0, 300)}`);
  }
  let text = '';
  let refusal = '';
  let finishReason = null;
  let usage = null;
  let buf = '';
  for await (const chunk of res.body) {
    buf += new TextDecoder().decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6);
      if (payload === '[DONE]') return { text, refusal, finishReason, usage, model };
      let ev; try { ev = JSON.parse(payload); } catch { continue; }
      if (ev.usage) usage = ev.usage;
      const c = ev.choices?.[0];
      if (!c) continue;
      if (c.finish_reason) finishReason = c.finish_reason;
      const d = c.delta || {};
      if (typeof d.content === 'string' && d.content) {
        text += d.content;
        onText(d.content);
      }
      if (typeof d.refusal === 'string' && d.refusal) refusal += d.refusal;
    }
  }
  return { text, refusal, finishReason, usage, model };
}

// ── Mistral lane ─────────────────────────────────────────────────────────────
// Non-streaming chat completion with bounded retry on transient failures.
// Prod 2026-12-05: a single Cloudflare 520 (HTML error page from Mistral's
// edge, status page green) killed an email-campaign generation. The Claude
// lane already retries this class (isTransientLLMError above); the Mistral
// lane did not. Transient = 429, 5xx (incl. 520/524 edge errors), network
// drops and timeouts; any other 4xx is our bug and fails fast. Returns the
// final Response so the caller keeps its own ok/error handling. The timeout
// only catches true hangs — a slow 8000-token generation gets 5 minutes.
export async function fetchMistralChat({ body, maxAttempts = 3, timeoutMs = 300000, log = () => {} }) {
  if (!process.env.MISTRAL_API_KEY) throw new Error('MISTRAL_API_KEY not configured');
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch('https://api.mistral.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.MISTRAL_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const transient = res.status === 429 || res.status >= 500;
      if (!transient || attempt === maxAttempts) return res;
      log(`[MISTRAL] ${res.status} transient; retry ${attempt}/${maxAttempts - 1}`);
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) throw err;
      log(`[MISTRAL] ${err?.name || 'network'}: ${err?.message}; retry ${attempt}/${maxAttempts - 1}`);
    }
    await sleep(400 * 2 ** (attempt - 1)); // 400ms, 800ms, … — same backoff as the Claude lane
  }
  throw lastErr; // loop always returns or throws above; honest exhaustiveness
}

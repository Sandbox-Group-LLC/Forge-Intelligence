// JSON / LLM-output parsing helpers, extracted from server.js during the
// decomposition. safeParseLLM depends on extractJSON; both live here together.
// Pure functions, no external dependencies.

export function extractJSON(text, type = 'object') {
  const open = type === 'array' ? '[' : '{';
  const close = type === 'array' ? ']' : '}';
  const start = text.indexOf(open);
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  // JSON was truncated (hit token limit) — attempt recovery by closing open structures
  if (depth > 0) {
    let partial = text.slice(start).trimEnd();
    // Remove any trailing incomplete string or value
    partial = partial.replace(/,\s*$/, '').replace(/"[^"]*$/, '"truncated"');
    // Close all open braces/brackets
    const stack = [];
    for (const ch of partial) {
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') stack.pop();
    }
    partial += stack.reverse().join('');
    try { JSON.parse(partial); return partial; } catch(e) { /* unrecoverable */ }
  }
  // Truncation mid-value ("score": with no number) makes the close-the-braces
  // pass invalid, so a GEO scorer array was discarded even when earlier objects
  // were complete. Keep every fully closed element instead.
  if (type === 'array') {
    const salvaged = salvageTruncatedArray(text);
    if (salvaged) return salvaged;
  }
  return null;
}

// Return a JSON array of every element that closed before the text ran out.
function salvageTruncatedArray(text) {
  const start = text.indexOf('[');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  let lastGood = -1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (ch === '}' && depth === 1) lastGood = i;
      if (ch === ']' && depth === 0) return text.slice(start, i + 1);
    }
  }
  if (lastGood < 0) return null;
  const candidate = text.slice(start, lastGood + 1).replace(/,\s*$/, '') + ']';
  try {
    const parsed = JSON.parse(candidate);
    return Array.isArray(parsed) && parsed.length ? candidate : null;
  } catch {
    return null;
  }
}

// Not a library. Not an npm package. Just a dev who got tired of Claude's newlines.
// ── Shared LLM JSON parser — sanitise + recover ──────────────────────────────
export function safeParseLLM(raw, type = 'object', caller = 'unknown') {
  const stripped = raw
    .replace(/```(?:json)?\s*/g, '')
    .replace(/[\uFEFF\u200B\u200C\u200D\u2060\u00A0]/g, '')
    .trim();
  const extracted = extractJSON(stripped, type) || stripped;
  // Step 2: fast path
  try { return JSON.parse(extracted); } catch(_) {}
  // Step 3: control chars + trailing commas
  try {
    const sanitized = extracted
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
      .replace(/(?<!\\)\n(?=(?:[^"]*"[^"]*")*[^"]*"[^"]*$)/g, '\\n')
      .replace(/,\s*([\]\}])/g, '$1');
    const result = JSON.parse(sanitized);
    console.warn('[safeParseLLM] Step 3 recovery (' + caller + ') control chars/trailing commas');
    return result;
  } catch(_) {}
  // Step 4: brute-force
  try {
    const brute = extracted
      .replace(/\r/g, '')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t')
      .replace(/[\x00-\x1f]/g, ' ')
      .replace(/,\s*([\]\}])/g, '$1')
      .replace(/("\s*)(\n\s*")/g, '$1,$2')
      .replace(/(\}\s*)(\{)/g, '$1,$2')
      .replace(/("\s*)(\{)/g, '$1,$2')
      .replace(/(\}\s*)(")/g, '$1,$2')
      .replace(/([\]\}])\s*([\[\{])/g, '$1,$2')
      .replace(/(")\s*(")/g, '$1,$2');
    const result = JSON.parse(brute);
    console.warn('[safeParseLLM] Step 4 recovery (' + caller + ') brute-force escape');
    return result;
  } catch(_) {}
  // Step 5: nuclear
  try {
    const open = type === 'array' ? '[' : '{';
    const close = type === 'array' ? ']' : '}';
    const first = stripped.indexOf(open);
    const last = stripped.lastIndexOf(close);
    if (first !== -1 && last > first) {
      const sliced = stripped.slice(first, last + 1)
        .replace(/[\x00-\x1f]/g, ' ')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '')
        .replace(/\t/g, '\\t')
        .replace(/,\s*([\]\}])/g, '$1');
      const result = JSON.parse(sliced);
      console.warn('[safeParseLLM] NUCLEAR Step 5 recovery (' + caller + ') prompt is broken. First 80: ' + stripped.slice(0, 80).replace(/\n/g, ' '));
      return result;
    }
  } catch(_) {}
  console.error('[safeParseLLM] TOTAL FAILURE (' + caller + ') First 300:', stripped.slice(0, 300));
  throw new Error('LLM JSON parse failed after recovery');
}

// extractJSON hands back the model's JSON as TEXT and safeParseLLM a parsed value of whatever shape it
// found. This is the one to call where a route needs a real array or a real object: it parses, then refuses
// the wrong shape. Without that refusal a route counts characters as items (a gap map once logged
// "Complete — 19970 gaps") and stores a string where every reader expects a container.
export function parseLLMJSON(raw, type = 'object', caller = 'unknown') {
  const wanted = type === 'array' ? 'an array' : 'an object';
  const stripped = String(raw ?? '').replace(/```(?:json)?\s*/g, '').trim();
  // safeParseLLM(type 'object') on a bare array returns the FIRST object inside it and drops the rest.
  if (type === 'object' && stripped.startsWith('[')) {
    console.error('[parseLLMJSON] ' + caller + ': wanted ' + wanted + ' and the answer is an array');
    throw new Error('LLM JSON was not ' + wanted);
  }
  const value = safeParseLLM(raw, type, caller);
  if (type === 'array' ? Array.isArray(value) : (value && typeof value === 'object' && !Array.isArray(value))) return value;
  console.error('[parseLLMJSON] ' + caller + ': wanted ' + wanted + ' and got ' + (Array.isArray(value) ? 'an array' : typeof value));
  throw new Error('LLM JSON was not ' + wanted);
}

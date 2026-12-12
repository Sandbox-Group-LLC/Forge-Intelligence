import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

// The five Brand Intelligence deliverables (gap map, blind spots, whitespace, pivot, compliance) were assigned
// straight from extractJSON(), which returns the model's JSON as TEXT. So `.length` counted characters: the
// progress line read "19970 competitive gaps identified", the log read "Complete — 19970 gaps", and the rows
// were stored double-wrapped. These tests keep the routes on the parser that returns a real container.
const src = readFileSync(new URL('../src/server/routes/strategy.js', import.meta.url), 'utf8');

describe('strategy deliverable routes', () => {
  it('never assign extractJSON() to a deliverable: it returns JSON text, not a parsed value', () => {
    expect(src).not.toMatch(/=\s*extractJSON\(/);
  });

  it('parse each of the five deliverables through parseLLMJSON, and name the caller', () => {
    expect(src).toContain("parseLLMJSON(synthesisRes.content[0].text, 'array', 'gap-map')");
    expect(src).toContain("parseLLMJSON(synthesisRes.content[0].text, 'array', 'blind-spots')");
    expect(src).toContain("parseLLMJSON(synthesisRes.content[0].text, 'array', 'whitespace')");
    expect(src).toContain("parseLLMJSON(synthesisRes.content[0].text, 'object', 'pivot')");
    expect(src).toContain("parseLLMJSON(auditRes.content[0].text, 'object', 'compliance')");
    expect(src.match(/parseLLMJSON\(/g)).toHaveLength(5);
  });
});

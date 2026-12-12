import { describe, it, expect } from 'vitest';
import { extractJSON, safeParseLLM, parseLLMJSON } from '../src/server/llm-json.js';

describe('extractJSON', () => {
  it('extracts a balanced object from surrounding text', () => {
    expect(extractJSON('prefix {"a":1} suffix')).toBe('{"a":1}');
  });

  it('extracts an array when type=array', () => {
    expect(extractJSON('noise [1, 2, 3] more', 'array')).toBe('[1, 2, 3]');
  });

  it('returns null when there is no opening token', () => {
    expect(extractJSON('no json here')).toBeNull();
  });

  it('recovers a truncated string value by closing open structures', () => {
    const out = extractJSON('{"a": "hello wor');
    expect(out).not.toBeNull();
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('returns null for truncation it cannot repair (cut mid-structure, no value yet)', () => {
    expect(extractJSON('{"a": {"b": 1')).toBeNull();
  });

  it('keeps complete objects when a JSON array is cut off mid-value', () => {
    const raw = `[\n{"platform":"ChatGPT","topic":"Stopping staff from pasting client briefs","score":62,"quickWin":false},\n{"platform":"Perplexity","topic":"Stopping staff from pasting client briefs","score":`;
    const out = extractJSON(raw, 'array');
    expect(JSON.parse(out)).toEqual([
      { platform: 'ChatGPT', topic: 'Stopping staff from pasting client briefs', score: 62, quickWin: false },
    ]);
  });
});

describe('safeParseLLM', () => {
  it('parses clean JSON', () => {
    expect(safeParseLLM('{"x": 1}')).toEqual({ x: 1 });
  });

  it('strips code fences before parsing', () => {
    expect(safeParseLLM('```json\n{"x": 2}\n```')).toEqual({ x: 2 });
  });

  it('recovers trailing commas', () => {
    expect(safeParseLLM('{"a": 1, "b": 2,}')).toEqual({ a: 1, b: 2 });
  });

  it('throws after exhausting recovery on non-JSON', () => {
    expect(() => safeParseLLM('not json at all', 'object', 'test')).toThrow();
  });
});

describe('parseLLMJSON', () => {
  it('returns a real array out of the prose around it', () => {
    const gaps = parseLLMJSON('Sure! Here it is:\n[{"position":"a"},{"position":"b"}]\nHope that helps.', 'array', 'test');
    expect(Array.isArray(gaps)).toBe(true);
    expect(gaps).toEqual([{ position: 'a' }, { position: 'b' }]);
  });

  it('makes a count a count of items, not of characters (a gap map once logged 19970 gaps for 7)', () => {
    const seven = JSON.stringify(Array.from({ length: 7 }, (_, i) => ({ position: 'gap ' + i, score: 90 - i })));
    expect(seven.length).toBeGreaterThan(100);
    expect(parseLLMJSON(seven, 'array', 'gap-map').length).toBe(7);
  });

  it('returns a real object', () => {
    expect(parseLLMJSON('{"pivotStatement":"publish the numbers"}', 'object', 'test')).toEqual({ pivotStatement: 'publish the numbers' });
  });

  it('recovers a messy array: a trailing comma and a control character', () => {
    expect(parseLLMJSON('[{"a": "x\x01y"},]', 'array', 'test')).toEqual([{ a: 'x y' }]);
  });

  it('salvages every element that closed before the answer ran out', () => {
    expect(parseLLMJSON('[{"a":1},{"a":2},{"b":', 'array', 'test')).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('refuses an object where an array was asked for', () => {
    expect(() => parseLLMJSON('{"a":1}', 'array', 'test')).toThrow('LLM JSON was not an array');
  });

  it('refuses a bare array where an object was asked for, instead of returning its first element', () => {
    expect(() => parseLLMJSON('[{"a":1},{"a":2}]', 'object', 'test')).toThrow('LLM JSON was not an object');
  });

  it('refuses text that is not JSON at all', () => {
    expect(() => parseLLMJSON('no json here', 'array', 'test')).toThrow();
  });
});

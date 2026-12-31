// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GeoOpportunityTable } from '../src/components/GeoOpportunityTable';

// Synthetic topics only.
const OPPS = [
  { id: 'a', topic: 'How to evaluate a B2B content intelligence platform', platformScores: { chatgpt: 82, perplexity: 74, aiOverviews: 61, gemini: 77 }, quickWin: true },
  { id: 'b', topic: 'Audience blind spots', platformScores: { chatgpt: 64 }, quickWin: false },
];

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function mount(selected, onChange = vi.fn()) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => root.render(h(GeoOpportunityTable, { opportunities: OPPS, selectedIds: new Set(selected), onChange })));
  return { el, onChange, unmount: () => act(() => root.unmount()) };
}

describe('GeoOpportunityTable', () => {
  it('keeps the desktop table: 7 headers in the original order', () => {
    const html = renderToStaticMarkup(h(GeoOpportunityTable, { opportunities: OPPS, selectedIds: new Set(), onChange: () => {} }));
    const doc = new window.DOMParser().parseFromString(html, 'text/html');
    const ths = [...doc.querySelectorAll('thead th')].map(t => t.textContent.trim());
    expect(ths).toEqual(['Select all', 'Topic', 'ChatGPT', 'Perplexity', 'AI Overviews', 'Gemini', 'Quick Win']);
    expect(doc.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(doc.querySelectorAll('tbody tr')[0].querySelectorAll('td')).toHaveLength(7);
  });

  it('labels every checkbox for assistive tech', () => {
    const { el, unmount } = mount([]);
    const labels = [...el.querySelectorAll('input[type=checkbox]')].map(c => c.getAttribute('aria-label'));
    expect(labels).toEqual(['Select all topics', 'Select How to evaluate a B2B content intelligence platform', 'Select Audience blind spots']);
    unmount();
  });

  it('carries a label with every score (shown on the stacked mobile cards)', () => {
    const { el, unmount } = mount([]);
    const first = el.querySelectorAll('tbody tr')[0];
    const pairs = [...first.querySelectorAll('.geo-score-cell')].map(td => [td.querySelector('.geo-score-label').textContent, td.querySelector('.geo-score-value').textContent]);
    expect(pairs).toEqual([['ChatGPT', '82'], ['Perplexity', '74'], ['AI Overviews', '61'], ['Gemini', '77']]);
    // Missing scores render 0, never blank
    const second = el.querySelectorAll('tbody tr')[1];
    expect([...second.querySelectorAll('.geo-score-value')].map(s => s.textContent)).toEqual(['64', '0', '0', '0']);
    // Quick Win only where flagged; empty cell otherwise (hidden on mobile via :empty)
    expect(first.querySelector('.geo-qw-cell').textContent).toContain('Quick Win');
    expect(second.querySelector('.geo-qw-cell').innerHTML).toBe('');
    unmount();
  });

  it('row checkbox toggles one id; select-all selects every id; unchecking clears', () => {
    const { el, onChange, unmount } = mount(['a']);
    const rowB = el.querySelector('input[aria-label="Select Audience blind spots"]');
    act(() => rowB.click());
    expect([...onChange.mock.calls.at(-1)[0]].sort()).toEqual(['a', 'b']);

    const all = el.querySelector('input[aria-label="Select all topics"]');
    expect(all.checked).toBe(false);
    act(() => all.click());
    expect([...onChange.mock.calls.at(-1)[0]].sort()).toEqual(['a', 'b']);
    unmount();

    const full = mount(['a', 'b']);
    const all2 = full.el.querySelector('input[aria-label="Select all topics"]');
    expect(all2.checked).toBe(true);
    act(() => all2.click());
    expect([...full.onChange.mock.calls.at(-1)[0]]).toEqual([]);
    expect(full.el.querySelectorAll('tr.geo-row-selected')).toHaveLength(2);
    full.unmount();
  });

  it('shows the empty state when nothing is available', () => {
    const html = renderToStaticMarkup(h(GeoOpportunityTable, { opportunities: [], selectedIds: new Set(), onChange: () => {} }));
    expect(html).toContain('No opportunities available');
    expect(html).not.toContain('checked=""');
  });
});

// GEO Opportunity table — the cherry-pick list on the GEO Strategist page.
// Desktop: a classic 7-column table. Phones (≤700px, see GeoStrategistPage.css
// "Opportunity table — stacked mobile"): each row restacks as a card showing
// the full topic, Quick Win, and all four labeled scores in a 2×2 grid, with
// no sideways scrolling. Same DOM for both; the per-score labels are visible
// only on mobile (on desktop the column headers carry them).

export interface OpportunityRow {
  id: string;
  topic: string;
  platformScores?: { chatgpt?: number; perplexity?: number; aiOverviews?: number; gemini?: number };
  quickWin: boolean;
}

const PLATFORMS: Array<{ key: 'chatgpt' | 'perplexity' | 'aiOverviews' | 'gemini'; label: string }> = [
  { key: 'chatgpt', label: 'ChatGPT' },
  { key: 'perplexity', label: 'Perplexity' },
  { key: 'aiOverviews', label: 'AI Overviews' },
  { key: 'gemini', label: 'Gemini' },
];

export function ScoreCell({ score }: { score: number }) {
  const color = score >= 70 ? 'var(--color-success)' : score >= 40 ? 'var(--color-warning)' : 'var(--color-text-muted)';
  return <span className="geo-score-value" style={{ color, fontWeight: 600 }}>{score}</span>;
}

type Props = {
  opportunities: OpportunityRow[]; // already filtered to status === 'discovered'
  selectedIds: Set<string>;
  onChange: (next: Set<string>) => void;
};

export function GeoOpportunityTable({ opportunities, selectedIds, onChange }: Props) {
  const allSelected = opportunities.length > 0 && opportunities.every(o => selectedIds.has(o.id));
  return (
    <div className="geo-table-wrap">
      <table className="geo-table">
        <thead>
          <tr>
            <th style={{ width: 36 }} className="geo-th-select">
              <label className="geo-select-all">
                <input
                  type="checkbox"
                  aria-label="Select all topics"
                  checked={allSelected}
                  onChange={e => onChange(e.target.checked ? new Set(opportunities.map(o => o.id)) : new Set())}
                />
                <span className="geo-select-all-text" aria-hidden="true">Select all</span>
              </label>
            </th>
            <th>Topic</th>
            {PLATFORMS.map(p => <th key={p.key} className="geo-th-score">{p.label}</th>)}
            <th><span className="geo-sr-only">Quick Win</span></th>
          </tr>
        </thead>
        <tbody>
          {opportunities.map(opp => {
            const checked = selectedIds.has(opp.id);
            return (
              <tr key={opp.id} className={[opp.quickWin ? 'quick-win-row' : '', checked ? 'geo-row-selected' : ''].filter(Boolean).join(' ')}>
                <td className="geo-select-cell">
                  <input
                    type="checkbox"
                    aria-label={`Select ${opp.topic}`}
                    checked={checked}
                    onChange={e => {
                      const next = new Set(selectedIds);
                      if (e.target.checked) next.add(opp.id); else next.delete(opp.id);
                      onChange(next);
                    }}
                  />
                </td>
                <td className="geo-topic-cell">{opp.topic}</td>
                {PLATFORMS.map(p => (
                  <td key={p.key} className={`geo-score-cell geo-score-${p.key}`}>
                    <span className="geo-score-label">{p.label}</span>
                    <ScoreCell score={opp.platformScores?.[p.key] || 0} />
                  </td>
                ))}
                <td className="geo-qw-cell">{opp.quickWin && <span className="quick-win-badge">⚡ Quick Win</span>}</td>
              </tr>
            );
          })}
          {opportunities.length === 0 && (
            <tr>
              <td colSpan={7} className="geo-table-empty" style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-secondary, #64748b)' }}>
                No opportunities available — all have been briefed or moved to backlog.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export default GeoOpportunityTable;

import { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { levelLabel } from '../utils/levels.js';
import { seriesKey, representativeEdition } from '../utils/series.js';

// Searches both tours, one row per tournament (not per season): clicking the
// row switches tour + month to its current edition and flashes the cell; the
// 🗓️ button opens the year-over-year history (onHistory).
export default function TournamentSearch({ allData, onJump, onHistory }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef(null);
  const rootRef = useRef(null);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = e => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const q = query.trim().toLowerCase();
  // Every season is in the data, so group editions into one result per
  // tournament (see utils/series.js). A tournament matches if any edition's
  // name or city does, so a former name still finds it. Each result shows its
  // current edition; order is ATP then WTA, by first appearance in the data
  // (calendar order).
  const results = q.length < 1 ? [] : ['atp', 'wta'].flatMap(tour => {
    const groups = new Map();
    for (const t of allData?.[tour] ?? []) {
      const key = seriesKey(t);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
    return [...groups.entries()]
      .filter(([, eds]) => eds.some(t => t.name.toLowerCase().includes(q) || (t.location ?? '').toLowerCase().includes(q)))
      .map(([key, eds]) => ({ ...representativeEdition(eds), tour, seriesKey: key, editionCount: eds.length }));
  }).slice(0, 8);

  const openHistory = t => {
    setQuery('');
    setOpen(false);
    inputRef.current?.blur();
    onHistory?.(t);
  };

  const select = t => {
    setQuery('');
    setOpen(false);
    inputRef.current?.blur();
    onJump(t);
  };

  const onKeyDown = e => {
    if (!open || results.length === 0) {
      if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur(); }
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIdx(i => (i + 1) % results.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIdx(i => (i - 1 + results.length) % results.length); }
    else if (e.key === 'Enter') { e.preventDefault(); select(results[Math.min(activeIdx, results.length - 1)]); }
    else if (e.key === 'Escape') { setQuery(''); setOpen(false); e.currentTarget.blur(); }
  };

  return (
    <div ref={rootRef} style={{ position: 'relative', width: '210px', flexShrink: 0 }}>
      <span
        style={{
          position: 'absolute', left: '9px', top: '50%', transform: 'translateY(-50%)',
          fontSize: '11px', color: '#4b5580', pointerEvents: 'none',
        }}
      >
        🔍
      </span>
      <input
        ref={inputRef}
        value={query}
        placeholder="Find tournament…"
        onChange={e => { setQuery(e.target.value); setOpen(true); setActiveIdx(0); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        style={{
          width: '100%',
          background: '#16162a',
          border: '1px solid #252540',
          borderRadius: '999px',
          color: '#e5e7eb',
          fontSize: '11px',
          fontWeight: '600',
          padding: '5px 10px 5px 26px',
          outline: 'none',
        }}
        onFocusCapture={e => (e.currentTarget.style.borderColor = '#3d3d70')}
        onBlurCapture={e => (e.currentTarget.style.borderColor = '#252540')}
      />

      {open && results.length > 0 && (
        <div
          style={{
            position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 9000,
            width: '300px', maxHeight: '320px', overflowY: 'auto',
            background: '#0c0c14', border: '1px solid #2a2a3a', borderRadius: '10px',
            boxShadow: '0 8px 32px rgba(0,0,0,0.8)',
            padding: '4px',
          }}
        >
          {results.map((t, i) => {
            const isAtp = t.tour === 'atp';
            return (
              <div
                key={`${t.tour}-${t.seriesKey}`}
                onMouseEnter={() => setActiveIdx(i)}
                onMouseDown={e => { e.preventDefault(); select(t); }}
                style={{
                  display: 'flex', alignItems: 'center', gap: '8px',
                  padding: '8px 10px', borderRadius: '6px', cursor: 'pointer',
                  background: i === activeIdx ? 'rgba(255,255,255,0.06)' : 'transparent',
                }}
              >
                <span
                  style={{
                    fontSize: '9px', fontWeight: '800', letterSpacing: '0.5px',
                    padding: '2px 6px', borderRadius: '4px', flexShrink: 0,
                    background: isAtp ? 'rgba(0,119,255,0.18)' : 'rgba(217,61,153,0.18)',
                    color: isAtp ? '#60b0ff' : '#f472b6',
                  }}
                >
                  {t.tour.toUpperCase()}
                </span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: '12px', fontWeight: '600', color: '#e5e7eb', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {t.name}
                  </div>
                  <div style={{ fontSize: '10px', color: '#6b7280', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {t.location} · {dayjs(t.start).format('MMM D')}–{dayjs(t.end).format('MMM D, YYYY')} · {levelLabel(t.level)}
                  </div>
                </div>
                {/* History: own mousedown so the row's jump doesn't fire too */}
                <button
                  type="button"
                  title={`Past editions (${t.editionCount})`}
                  aria-label={`${t.name} history`}
                  onMouseDown={e => { e.preventDefault(); e.stopPropagation(); openHistory(t); }}
                  style={{
                    flexShrink: 0, cursor: 'pointer',
                    background: 'transparent', border: '1px solid #2a2a3a', borderRadius: '6px',
                    color: '#9ca3af', fontSize: '12px', lineHeight: 1,
                    padding: '5px 6px',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = '#1e1e30'; e.currentTarget.style.color = 'white'; }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = '#9ca3af'; }}
                >
                  🗓️
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

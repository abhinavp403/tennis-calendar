import { useEffect } from 'react';
import dayjs from 'dayjs';
import { countryFlag } from '../utils/flags.js';
import { levelLabel, levelColor, isTeamEvent } from '../utils/levels.js';

// Year-over-year view of one tournament: every edition in the data, newest
// first, with its dates, level, city and result. Level and city are shown per
// year because they change (Austin 500 → 250, Canada alternating cities).
// Clicking a year jumps the calendar to that edition.

const tagStyle = color => ({
  fontSize: '12px', fontWeight: '700',
  padding: '3px 8px', borderRadius: '4px',
  background: `${color}26`, color,
  letterSpacing: '0.3px', whiteSpace: 'nowrap',
});

function status(t, today) {
  if (t.winner) return null;
  if (dayjs(t.start).isAfter(today, 'day')) return `Starts ${dayjs(t.start).format('MMM D')}`;
  if (!dayjs(t.end).isBefore(today, 'day')) return 'In progress';
  return 'Result pending';
}

export default function TournamentHistoryDialog({ editions, tour, players, onJump, onClose }) {
  useEffect(() => {
    const handler = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  const accentColor = tour === 'atp' ? '#0066cc' : '#be398d';
  const today = dayjs();
  const latest = editions[0];
  if (!latest) return null;

  // Flags: players.json for players; team events carry IOC codes themselves.
  const flag = (t, side) => countryFlag(
    isTeamEvent(t) ? t[`${side}_code`] : players?.[t[side]],
  );
  const name = (t, side) => t[`${side}_full`] ?? t[side];

  return (
    <div
      style={{
        position: 'fixed', inset: 0, zIndex: 10001,
        backgroundColor: 'rgba(0,0,0,0.7)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '24px',
      }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        style={{
          backgroundColor: '#13131a',
          border: `1px solid ${accentColor}`,
          borderRadius: '12px',
          width: '100%',
          maxWidth: '760px',
          maxHeight: '85vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 8px 40px rgba(0,0,0,0.9)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between',
            padding: '24px 28px 18px',
            borderBottom: '1px solid #2a2a3a',
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0, marginRight: '12px' }}>
            <div style={{ fontSize: '24px', fontWeight: '700', color: 'white' }}>
              {latest.name}
            </div>
          </div>
          <button
            onClick={onClose}
            style={{
              background: '#1a1a24', border: '1px solid #2a2a3a', borderRadius: '6px',
              color: '#9ca3af', fontSize: '22px', lineHeight: 1,
              width: '38px', height: '38px', cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              flexShrink: 0,
            }}
            onMouseEnter={e => (e.currentTarget.style.background = '#2a2a3a')}
            onMouseLeave={e => (e.currentTarget.style.background = '#1a1a24')}
          >
            ×
          </button>
        </div>

        {/* One row per edition */}
        <div style={{ overflowY: 'auto', padding: '14px 20px 20px' }}>
          {editions.map(t => {
            const pending = status(t, today);
            return (
              <div
                key={t.id}
                onClick={() => onJump(t)}
                title="Open on the calendar"
                style={{
                  display: 'grid',
                  gridTemplateColumns: '64px 1fr',
                  gap: '14px',
                  alignItems: 'center',
                  padding: '14px 12px',
                  borderRadius: '8px',
                  marginBottom: '4px',
                  background: 'rgba(255,255,255,0.02)',
                  cursor: 'pointer',
                }}
                onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.06)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
              >
                <div style={{ fontSize: '22px', fontWeight: '800', color: accentColor }}>
                  {t.start.slice(0, 4)}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', fontSize: '13.5px', color: '#9ca3af' }}>
                    {levelLabel(t.level) && <span style={tagStyle(levelColor(t.level))}>{levelLabel(t.level)}</span>}
                    <span>{dayjs(t.start).format('MMM D')}–{dayjs(t.end).format('MMM D')}</span>
                    <span>· {t.location}</span>
                    {t.surface && <span>· {t.surface}</span>}
                  </div>
                  <div style={{ marginTop: '6px', fontSize: '15.5px' }}>
                    {pending ? (
                      <span style={{ color: '#6b7280', fontStyle: 'italic' }}>{pending}</span>
                    ) : (
                      <>
                        <span style={{ color: '#fde68a', fontWeight: '700' }}>
                          🏆 {flag(t, 'winner')} {name(t, 'winner')}
                        </span>
                        {t.runner_up && (
                          <span style={{ color: '#9ca3af' }}>
                            {'  '}def. {flag(t, 'runner_up')} {name(t, 'runner_up')}
                          </span>
                        )}
                        {t.score && <span style={{ color: '#6b7280' }}> · {t.score}</span>}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Filter UI shared by the pilot Map tab and the Admin map:
//   <FilterButton>  funnel button that lives inside the map search bar
//   <FilterChip>    "3 filters active · Clear" chip floating over the map
//   <FilterSheet>   bottom sheet with the three filter groups
// Filter logic + persistence live in utils/mapFilters.js.

import { useMemo } from 'react'
import {
  DUE_OPTIONS, STATUS_OPTIONS, structureOptionsFor, matchesMapFilters, countActiveFilters,
} from '../utils/mapFilters'

export function FilterButton({ activeCount, onClick }) {
  return (
    <button
      type="button"
      className={`mf-btn${activeCount > 0 ? ' active' : ''}`}
      onClick={onClick}
      title="Filter sites"
      aria-label={activeCount > 0 ? `Filter sites (${activeCount} active)` : 'Filter sites'}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
      </svg>
      {activeCount > 0 && <span className="mf-btn-badge">{activeCount}</span>}
    </button>
  )
}

export function FilterChip({ activeCount, onOpen, onClear }) {
  if (activeCount <= 0) return null
  return (
    <div className="mf-chip">
      <button type="button" className="mf-chip-main" onClick={onOpen}>
        {activeCount} filter{activeCount === 1 ? '' : 's'} active
      </button>
      <span className="mf-chip-dot">·</span>
      <button type="button" className="mf-chip-clear" onClick={onClear}>Clear</button>
    </div>
  )
}

function toggled(list, key) {
  return list.includes(key) ? list.filter(k => k !== key) : [...list, key]
}

export function FilterSheet({ open, onClose, filters, setFilters, onClear, sites }) {
  const structureOptions = useMemo(() => structureOptionsFor(sites), [sites])
  const activeCount = countActiveFilters(filters)
  const matchCount = useMemo(
    () => (activeCount > 0 ? sites.filter(s => matchesMapFilters(s, filters)).length : sites.length),
    [sites, filters, activeCount]
  )

  if (!open) return null

  return (
    <div className="mf-overlay" onClick={onClose}>
      <div className="mf-sheet" onClick={e => e.stopPropagation()} role="dialog" aria-label="Filter sites">
        <div className="mf-sheet-header">
          <div className="mf-sheet-title">Filter sites</div>
          <button type="button" className="mf-sheet-close" onClick={onClose} aria-label="Close filters">✕</button>
        </div>
        <div className="mf-sheet-sub">
          Sites that don't match are dimmed on the map. Pick several in a group to see any of them.
        </div>

        <div className="mf-sheet-body">
          <div className="mf-group">
            <div className="mf-group-title">Structure type</div>
            <div className="mf-pills">
              {structureOptions.length === 0 && <span className="mf-empty">No sites loaded</span>}
              {structureOptions.map(o => (
                <button
                  type="button"
                  key={o.key}
                  className={`mf-pill${filters.structure.includes(o.key) ? ' active' : ''}`}
                  onClick={() => setFilters({ ...filters, structure: toggled(filters.structure, o.key) })}
                >
                  {o.label} <span className="mf-pill-count">{o.count}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="mf-group">
            <div className="mf-group-title">Due date</div>
            <div className="mf-pills">
              {DUE_OPTIONS.map(o => (
                <button
                  type="button"
                  key={o.key}
                  className={`mf-pill${filters.due.includes(o.key) ? ' active' : ''}`}
                  onClick={() => setFilters({ ...filters, due: toggled(filters.due, o.key) })}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mf-group">
            <div className="mf-group-title">Status</div>
            <div className="mf-pills">
              {STATUS_OPTIONS.map(o => (
                <button
                  type="button"
                  key={o.key}
                  className={`mf-pill${filters.status.includes(o.key) ? ' active' : ''}`}
                  onClick={() => setFilters({ ...filters, status: toggled(filters.status, o.key) })}
                >
                  <span className="mf-pill-swatch" style={{ background: o.color }} />
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="mf-sheet-footer">
          <div className="mf-match-count">
            {activeCount > 0 ? `${matchCount} of ${sites.length} sites match` : `${sites.length} sites`}
          </div>
          <button type="button" className="mf-clear-btn" onClick={onClear} disabled={activeCount === 0}>Clear all</button>
          <button type="button" className="mf-done-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  )
}

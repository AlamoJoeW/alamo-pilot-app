// Map filters (pilot Map tab, Admin map, and the Route tab's site checklist).
//
// Three filter groups — structure type, due date (Forecast Date), and status —
// combined with AND. Inside a group, picking several options means "any of
// these" (OR). A group with nothing picked doesn't restrict anything.
//
// Non-matching pins are DIMMED on the maps (not hidden), so a pilot keeps the
// geographic context. Selections persist on the device between sessions; the
// pilot map and the Admin map keep separate saved filters.

import { useCallback, useState } from 'react'
import { daysUntilDateStr } from './centralTime'
import { isCollectedSite, statusFilterKeyForSite } from './mapColors'

export const EMPTY_FILTERS = { structure: [], due: [], status: [] }

// Due-date buckets, by whole days from today (Central time). Collected sites
// never count as due — they're done — so they only show when no due filter is on.
export const DUE_OPTIONS = [
  { key: 'past',  label: 'Past due' },
  { key: 'today', label: 'Due today' },
  { key: 'next3', label: 'Next 3 days' },
  { key: 'week',  label: 'This week' },
  { key: 'later', label: 'Later' },
  { key: 'none',  label: 'No date' },
]

// Colors match the pin colors for the same status (see mapColors.js).
export const STATUS_OPTIONS = [
  { key: 'remaining',    label: 'Remaining',          color: '#ef4444' },
  { key: 'coordination', label: 'Needs coordination', color: '#f97316' },
  { key: 'partial',      label: 'Partial',            color: '#facc15' },
  { key: 'mob',          label: 'MOB Fee',            color: '#06b6d4' },
  { key: 'refly',        label: 'Refly',              color: '#7c3aed' },
  { key: 'collected',    label: 'Collected',          color: '#22c55e' },
  { key: 'closed',       label: 'Cancelled / Too tall', color: '#94a3b8' },
]

const NO_STRUCTURE_KEY = '__none__'
export const DIM_OPACITY = 0.25

// ── Structure type ──────────────────────────────────────────────────────────────

// Groups spelling variants ("Monopole", "monopole ", "MONOPOLE") under one key.
export function structureKeyForSite(site) {
  const norm = String(site.siteStructureType || '').replace(/\s+/g, ' ').trim().toLowerCase()
  return norm || NO_STRUCTURE_KEY
}

// Options for the Structure Type section, built from the sites actually loaded
// so the list always matches the data. Most common first, "Not specified" last.
export function structureOptionsFor(sites) {
  const byKey = new Map()
  for (const s of sites) {
    const key = structureKeyForSite(s)
    const entry = byKey.get(key)
    if (entry) {
      entry.count += 1
    } else {
      const label = key === NO_STRUCTURE_KEY ? 'Not specified' : String(s.siteStructureType).replace(/\s+/g, ' ').trim()
      byKey.set(key, { key, label, count: 1 })
    }
  }
  return [...byKey.values()].sort((a, b) => {
    if (a.key === NO_STRUCTURE_KEY) return 1
    if (b.key === NO_STRUCTURE_KEY) return -1
    return b.count - a.count || a.label.localeCompare(b.label)
  })
}

// ── Due date ────────────────────────────────────────────────────────────────────

export function dueBucketForSite(site) {
  if (!site.forecastDate) return 'none'
  if (isCollectedSite(site)) return null // finished — not "due" any more
  const days = daysUntilDateStr(site.forecastDate)
  if (days === null) return 'none'
  if (days < 0) return 'past'
  if (days === 0) return 'today'
  if (days <= 3) return 'next3'
  if (days <= 7) return 'week'
  return 'later'
}

// ── Matching ────────────────────────────────────────────────────────────────────

export function countActiveFilters(filters) {
  return (filters.structure?.length || 0) + (filters.due?.length || 0) + (filters.status?.length || 0)
}

export function matchesMapFilters(site, filters) {
  if (filters.structure?.length && !filters.structure.includes(structureKeyForSite(site))) return false
  if (filters.due?.length && !filters.due.includes(dueBucketForSite(site))) return false
  if (filters.status?.length && !filters.status.includes(statusFilterKeyForSite(site))) return false
  return true
}

// ── Persistence ─────────────────────────────────────────────────────────────────

function storageKey(scope) {
  return `alamo.mapFilters.v1.${scope}`
}

function strings(arr) {
  return Array.isArray(arr) ? arr.filter(v => typeof v === 'string') : []
}

function loadFilters(scope) {
  try {
    const raw = window.localStorage.getItem(storageKey(scope))
    if (!raw) return EMPTY_FILTERS
    const parsed = JSON.parse(raw)
    return { structure: strings(parsed.structure), due: strings(parsed.due), status: strings(parsed.status) }
  } catch {
    return EMPTY_FILTERS
  }
}

function saveFilters(scope, filters) {
  try {
    window.localStorage.setItem(storageKey(scope), JSON.stringify(filters))
  } catch {
    // Private browsing / storage full — filters just won't persist this time.
  }
}

// scope: 'pilot' (Map tab + Route tab share it) or 'admin'.
export function useMapFilters(scope) {
  const [filters, setFiltersState] = useState(() => loadFilters(scope))
  const setFilters = useCallback(next => {
    setFiltersState(next)
    saveFilters(scope, next)
  }, [scope])
  const clearFilters = useCallback(() => {
    setFiltersState(EMPTY_FILTERS)
    saveFilters(scope, EMPTY_FILTERS)
  }, [scope])
  return { filters, setFilters, clearFilters }
}

// ── Leaflet helpers (shared by MapView + AdminView) ─────────────────────────────

// Dims/restores a single marker. Dimmed pins also drop behind bright ones so a
// faded pin can never sit on top of (and swallow a tap meant for) a matching one.
export function applyDimToMarker(marker, dim) {
  marker.__mfDim = dim
  marker.setOpacity(dim ? DIM_OPACITY : 1)
  marker.setZIndexOffset(dim ? -1000 : 0)
}

// Cluster bubbles normally show how many pins they hold. While filters are on
// they show how many MATCHING pins they hold, and fade out entirely when none
// do — otherwise zoomed-out bubbles would hide the dimming completely.
export function makeClusterIconCreator(getFilters) {
  return function iconCreateFunction(cluster) {
    const L = window.L
    const children = cluster.getAllChildMarkers()
    const filtering = countActiveFilters(getFilters()) > 0
    const shown = filtering ? children.filter(m => !m.__mfDim).length : children.length
    const size = children.length < 10 ? 'small' : children.length < 100 ? 'medium' : 'large'
    const dimClass = filtering && shown === 0 ? ' mf-cluster-dim' : ''
    return L.divIcon({
      html: `<div><span>${filtering && shown === 0 ? '' : shown}</span></div>`,
      className: `marker-cluster marker-cluster-${size}${dimClass}`,
      iconSize: L.point(40, 40),
    })
  }
}

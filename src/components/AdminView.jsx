import { useEffect, useRef, useState, useCallback } from 'react'
import { fetchAdminData, fetchCollectedSites, updateSiteNotes, updateSitePinIcon, fetchTfrs } from '../utils/api'
import { colorForSite, pinColorForSite, isSiteDone, statusBucketForSite, urgencyBoostPx } from '../utils/mapColors'
import { isMarkedToday, isAddedToday, formatCentralTime } from '../utils/centralTime'
import { createRadarLayer, fetchLatestRadarTime } from '../utils/radarLayer'
import {
  createSunShadowLayer, SUN_SHADOW_LEGEND, SUN_SLIDER_MIN, SUN_SLIDER_MAX, SUN_SLIDER_STEP,
  centralDayStartMs, currentSunMinute, sunMinuteLabel,
} from '../utils/sunShadowLayer'
import { createAirspaceLayer, loadTfrLayer, AIRSPACE_LEGEND, TFR_LEGEND_ITEM, AIRSPACE_MIN_ZOOM } from '../utils/airspaceLayer'
import { tileLayerFor } from '../utils/mapLayers'
import { quadcopterIcon, makeSiteIcon } from '../utils/mapIcons'
import { sortSites, SORT_OPTIONS } from '../utils/sortSites'
import { formatDateOnly } from '../utils/formatDate'
import { matchesSearch } from '../utils/searchSites'
import AdminSiteDetail from './AdminSiteDetail'
import { useMapFilters, matchesMapFilters, countActiveFilters, applyDimToMarker, makeClusterIconCreator } from '../utils/mapFilters'
import { FilterButton, FilterChip, FilterSheet } from './MapFilters'

const PILOT_COLORS = ['#3b82f6', '#a855f7', '#14b8a6', '#f59e0b', '#ec4899', '#84cc16', '#06b6d4', '#f43f5e']

function colorForPilot(pilotId) {
  let hash = 0
  for (let i = 0; i < pilotId.length; i++) hash = (hash * 31 + pilotId.charCodeAt(i)) >>> 0
  return PILOT_COLORS[hash % PILOT_COLORS.length]
}

function timeAgo(iso) {
  if (!iso) return null
  const diffMs = Date.now() - new Date(iso).getTime()
  const mins = Math.round(diffMs / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.round(mins / 60)
  return `${hrs}h ago`
}

// Same check used in SiteList.jsx / MapView.jsx / SiteDetail.jsx.
function isReflySite(site) {
  return !!site.refly || site.mapColor === 'Refly' || site.mapColor === 'Refly Further Coordination Required'
}

// Same bucketing used for the pilot List view's filter tabs — keeps the Admin
// List's filter tabs and counts consistent with the pilot's own List view.
function getSiteStatus(site) {
  return statusBucketForSite(site) || 'none'
}

// Site marker — same shape-per-icon-type as the pilot's own map (utils/mapIcons.js),
// since the "App Pin Icon" field a pilot sets in SiteDetail is now synced, not local.
function siteIcon(color, pinIcon, isNew, boost = 0) {
  return makeSiteIcon(color, pinIcon, 18, false, isNew, boost)
}

// Live pilot location marker — same black quadcopter shape as the pilot's own
// "You are here" marker in MapView.jsx. Pilots are told apart by the tooltip
// (name) and the color-coded chip strip below, not the icon color.
function pilotIcon() {
  return quadcopterIcon(30)
}

export default function AdminView() {
  const mapRef = useRef(null)
  const wrapperRef = useRef(null)
  const mapInstance = useRef(null)
  const tileLayerRef = useRef(null)
  // Site markers live in this cluster group (like the pilot Map tab) so admins
  // can turn grouping on/off for map speed; falls back to a plain layerGroup
  // if the CDN clustering plugin didn't load. Pilot GPS markers below are
  // intentionally left out of this group — there are only ever a handful of
  // pilots and admins need to always see each one individually.
  const clusterGroupRef = useRef(null)
  const siteMarkersRef = useRef([])
  // Keyed lookup of the same markers, built alongside siteMarkersRef during
  // the rebuild effect below — lets the search box find a specific site's
  // marker (to zoom to + pop its tooltip open) without needing the fuller
  // diffed-Map marker architecture the pilot Map tab uses.
  const siteMarkerByIdRef = useRef(new Map())
  const pilotMarkersRef = useRef([])
  const clusterInitRef = useRef(false) // skips the swap effect on first mount
  const hasFitRef = useRef(false) // fit-to-bounds happens once per view-open, not on every 60s refresh
  const pilotStripRef = useRef(null) // the scrollable pilot chip strip itself
  const pilotScrollbarRef = useRef(null) // the custom slider track rendered below it

  const [sites, setSites] = useState([])
  const [pilots, setPilots] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [asOf, setAsOf] = useState(null)
  const [hiddenPilotIds, setHiddenPilotIds] = useState(() => new Set())
  const [markedTodayOnly, setMarkedTodayOnly] = useState(false)
  const [markedTodaySites, setMarkedTodaySites] = useState([])
  // 'yesterday' | 'week' | null — narrows to sites in Joe's Airtable
  // "Collected Yesterday" views / the last 7 Central days. Fetched as a set of
  // record IDs from api/admin.js?collected=… and intersected with `sites`.
  const [collectedRange, setCollectedRange] = useState(null)
  const [collectedSites, setCollectedSites] = useState([])
  const [collectedLoading, setCollectedLoading] = useState(false)
  const [satellite, setSatellite] = useState(false)
  const [clustered, setClustered] = useState(true)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [mapSearch, setMapSearch] = useState('')
  // Structure / due date / status filters for the Admin map (saved separately from the pilot map's).
  const { filters, setFilters, clearFilters } = useMapFilters('admin')
  const [filterOpen, setFilterOpen] = useState(false)
  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const wasFilteringRef = useRef(false)
  const activeFilterCount = countActiveFilters(filters)
  // Radar overlay — same on-demand, pilot/admin-toggled, never-auto-refreshing
  // behavior as the pilot Map tab (see MapView.jsx's identical block): a
  // stale frame nobody asked to refresh is worse than no radar for a go/no-go
  // read, so the "as of HH:MM" chip is load-bearing, not decorative.
  const [radarOn, setRadarOn] = useState(false)
  const [radarStatus, setRadarStatus] = useState('idle') // idle | loading | ready | error
  const [radarTime, setRadarTime] = useState(null)
  const radarLayerRef = useRef(null)
  // Sun "shadow" overlay — shades where the sun is bad for level-gimbal
  // collections at a chosen time today (Admin only, see utils/sunShadowLayer.js).
  // sunMin = minutes since Central midnight; starts at "now".
  const [sunOn, setSunOn] = useState(false)
  const [sunMin, setSunMin] = useState(() => currentSunMinute())
  const sunLayerRef = useRef(null)
  // FAA Class B/C/D/Surface-E airspace overlay — same behavior as the pilot
  // Map tab (MapView.jsx): off by default, esri-leaflet layer created lazily
  // on first toggle-on, and only attached to the map at/above
  // AIRSPACE_MIN_ZOOM so a zoomed-out admin view (it opens at zoom 7 over
  // all of Texas) doesn't try to fetch hundreds of airport polygons.
  const [airspaceOn, setAirspaceOn] = useState(false)
  const [mapZoom, setMapZoom] = useState(7)
  const airspaceLayerRef = useRef(null)
  const tfrLayerRef = useRef(null) // Leaflet GeoJSON layer of current FAA TFRs, created lazily on first toggle-on
  const [mode, setMode] = useState('map') // 'map' | 'list'
  const [selectedPilotId, setSelectedPilotId] = useState(null)
  const [selectedSite, setSelectedSite] = useState(null)
  const [statusFilter, setStatusFilter] = useState('all')
  const [sortKey, setSortKey] = useState('siteId')
  const [listSearch, setListSearch] = useState('')
  // Drives the custom pilot-strip slider below — native scrollbars on the strip
  // are hidden (see .filter-tabs CSS), so a desktop mouse user has no visible
  // way to grab-scroll it otherwise; this tracks scrollLeft/scrollWidth/clientWidth
  // so the slider thumb can mirror the strip's real scroll position/size.
  const [pilotStripMetrics, setPilotStripMetrics] = useState({ scrollLeft: 0, scrollWidth: 0, clientWidth: 0 })

  // Applied before the pilot chip strip's own show/hide — "Marked Today" narrows
  // the pool down to sites a pilot touched today, and everything downstream
  // (map pins, list rows, chip strip membership + done/total counts) reads from
  // this instead of the raw `sites` list.
  // Collected buttons swap the whole pool for the sites in Joe's Airtable
  // collected views (the main list omits most already-collected sites).
  // "Marked Today" also merges in sites queried straight from Airtable by
  // App Status Set At, so sites that left the main view after the pilot's
  // EOD (view membership changes) still show up.
  const basePool = collectedRange ? collectedSites : sites
  const mergedTodayPool = (() => {
    if (!markedTodayOnly) return basePool
    const byId = new Map(basePool.map(s => [s.id, s]))
    markedTodaySites.forEach(s => { if (!byId.has(s.id)) byId.set(s.id, s) })
    return [...byId.values()]
  })()
  const visibleSites = markedTodayOnly ? mergedTodayPool.filter(isMarkedToday) : basePool

  const load = useCallback(async () => {
    setError('')
    try {
      const data = await fetchAdminData()
      setSites(data.sites || [])
      setPilots(data.pilots || [])
      setAsOf(new Date().toISOString())
    } catch (err) {
      setError(err.message === 'FORBIDDEN' ? 'Admin access required' : 'Failed to load admin data')
    } finally {
      setLoading(false)
    }
  }, [])

  // Re-pull the collected-ID set when the range changes and after each 60s
  // refresh (asOf changes), so the filter doesn't go stale while it's on.
  useEffect(() => {
    if (!collectedRange) { setCollectedSites([]); return }
    let cancelled = false
    setCollectedLoading(true)
    fetchCollectedSites(collectedRange)
      .then(list => { if (!cancelled) setCollectedSites(list) })
      .catch(() => { if (!cancelled) setError('Failed to load collected sites') })
      .finally(() => { if (!cancelled) setCollectedLoading(false) })
    return () => { cancelled = true }
  }, [collectedRange, asOf])

  // Marked Today: pull today's marked sites straight from Airtable (not the
  // view), re-pulled on toggle and each 60s refresh.
  useEffect(() => {
    if (!markedTodayOnly) { setMarkedTodaySites([]); return }
    let cancelled = false
    fetchCollectedSites('today')
      .then(list => { if (!cancelled) setMarkedTodaySites(list) })
      .catch(() => { if (!cancelled) setError('Failed to load marked-today sites') })
    return () => { cancelled = true }
  }, [markedTodayOnly, asOf])

  // Initial load + auto-refresh every 60s while this view is open
  useEffect(() => {
    load()
    const interval = setInterval(load, 60000)
    return () => clearInterval(interval)
  }, [load])

  // Keeps the custom pilot-strip slider in sync with the strip's actual scroll
  // position/size. Re-measures on scroll, on element resize (e.g. window resize
  // changing available width), and whenever the pilot/site data changes (new
  // chips can change scrollWidth without the strip's own box size changing, which
  // ResizeObserver alone wouldn't catch).
  useEffect(() => {
    const strip = pilotStripRef.current
    if (!strip) return

    const measure = () => {
      setPilotStripMetrics({
        scrollLeft: strip.scrollLeft,
        scrollWidth: strip.scrollWidth,
        clientWidth: strip.clientWidth,
      })
    }

    measure()
    strip.addEventListener('scroll', measure, { passive: true })

    const ro = new ResizeObserver(measure)
    ro.observe(strip)

    return () => {
      strip.removeEventListener('scroll', measure)
      ro.disconnect()
    }
  }, [pilots, visibleSites])

  // Initialize map once
  useEffect(() => {
    if (mapInstance.current) return
    const L = window.L
    if (!L) return
    const map = L.map(mapRef.current, {
      center: [32.7767, -96.7970],
      zoom: 7,
      zoomControl: true,
      // MarkerClusterGroup.onAdd() reads map.getMaxZoom() immediately and
      // throws if nothing's supplied one yet — same fix as the pilot Map tab.
      maxZoom: 19,
    })
    mapInstance.current = map

    // Feeds `mapZoom` so the airspace effect below knows when to add/remove
    // that layer relative to AIRSPACE_MIN_ZOOM.
    map.on('zoomend', () => setMapZoom(map.getZoom()))

    const clusterGroup = clustered && L.markerClusterGroup
      ? L.markerClusterGroup({ chunkedLoading: true, iconCreateFunction: makeClusterIconCreator(() => filtersRef.current) })
      : L.layerGroup()
    clusterGroup.addTo(map)
    clusterGroupRef.current = clusterGroup

    return () => {
      map.remove()
      mapInstance.current = null
      clusterGroupRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Swaps the site-marker group between clustered and unclustered whenever the
  // toggle changes — moves existing markers to a fresh group instead of
  // rebuilding them. Skipped on mount since the init effect above already
  // creates the correctly-typed group.
  useEffect(() => {
    if (!clusterInitRef.current) {
      clusterInitRef.current = true
      return
    }
    const L = window.L
    const map = mapInstance.current
    if (!map || !L) return

    const oldGroup = clusterGroupRef.current
    if (oldGroup) map.removeLayer(oldGroup)

    const newGroup = clustered && L.markerClusterGroup
      ? L.markerClusterGroup({ chunkedLoading: true, iconCreateFunction: makeClusterIconCreator(() => filtersRef.current) })
      : L.layerGroup()

    if (siteMarkersRef.current.length > 0) {
      if (typeof newGroup.addLayers === 'function') newGroup.addLayers(siteMarkersRef.current)
      else siteMarkersRef.current.forEach(m => newGroup.addLayer(m))
    }

    newGroup.addTo(map)
    clusterGroupRef.current = newGroup
  }, [clustered])

  // Mirrors the pilot Map tab's fullscreen implementation — see the longer
  // comment there. Short version: iOS Safari has no Fullscreen API for
  // anything but <video>, so `isFullscreen` is our own state driven by the
  // .map-wrapper-fullscreen CSS class, and the native API (where supported)
  // is only called opportunistically as a chrome-hiding bonus.
  const nativeFsSupportedRef = useRef(
    typeof document !== 'undefined' && !!(document.fullscreenEnabled || document.webkitFullscreenEnabled)
  )

  useEffect(() => {
    function handleFullscreenChange() {
      const active = document.fullscreenElement === wrapperRef.current
        || document.webkitFullscreenElement === wrapperRef.current
      if (!active) setIsFullscreen(false)
    }
    document.addEventListener('fullscreenchange', handleFullscreenChange)
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => mapInstance.current?.invalidateSize(), 100)
    const prevOverflow = document.body.style.overflow
    if (isFullscreen) document.body.style.overflow = 'hidden'
    return () => {
      clearTimeout(t)
      document.body.style.overflow = prevOverflow
    }
  }, [isFullscreen])

  function toggleFullscreen() {
    const next = !isFullscreen
    setIsFullscreen(next)

    if (!nativeFsSupportedRef.current) return
    if (next) {
      const el = wrapperRef.current
      const req = el?.requestFullscreen || el?.webkitRequestFullscreen
      req?.call(el)?.catch?.(() => {})
    } else {
      const active = document.fullscreenElement || document.webkitFullscreenElement
      if (active) (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)
    }
  }

  // Swap the tile layer whenever the street/satellite toggle changes (also
  // runs once on mount to add the initial street layer).
  useEffect(() => {
    const L = window.L
    const map = mapInstance.current
    if (!map || !L) return
    if (tileLayerRef.current) map.removeLayer(tileLayerRef.current)
    const tile = tileLayerFor(satellite)
    tileLayerRef.current = L.tileLayer(tile.url, tile.options).addTo(map)
  }, [satellite])

  // Add/remove the airspace overlay when the toggle flips or the map zoom
  // crosses AIRSPACE_MIN_ZOOM — identical logic to MapView.jsx's effect. The
  // layer is created once and just added/removed afterwards, so toggling or
  // zooming in and out doesn't re-fetch what's already cached.
  useEffect(() => {
    const map = mapInstance.current
    if (!map) return

    const shouldShow = airspaceOn && mapZoom >= AIRSPACE_MIN_ZOOM

    if (shouldShow) {
      if (!airspaceLayerRef.current) {
        airspaceLayerRef.current = createAirspaceLayer()
      }
      airspaceLayerRef.current?.addTo(map)
    } else if (airspaceLayerRef.current) {
      map.removeLayer(airspaceLayerRef.current)
    }
  }, [airspaceOn, mapZoom])

  // FAA TFR polygons ride along with the airspace toggle (red shapes) at every
  // zoom level. Loaded once on first toggle-on via the TFR proxy, then just added
  // to / removed from the map.
  useEffect(() => {
    const map = mapInstance.current
    if (!map) return
    let cancelled = false

    if (airspaceOn) {
      const show = layer => { if (layer && !cancelled) layer.addTo(map) }
      if (tfrLayerRef.current) {
        show(tfrLayerRef.current)
      } else {
        loadTfrLayer(fetchTfrs).then(layer => {
          if (!layer) return
          tfrLayerRef.current = layer
          show(layer)
        })
      }
    } else if (tfrLayerRef.current) {
      map.removeLayer(tfrLayerRef.current)
    }
    return () => { cancelled = true }
  }, [airspaceOn])

  // Fetches the latest available radar scan time from NOAA and (re)points
  // the radar layer at it — same function shape as MapView.jsx's version,
  // just against AdminView's own map instance. Never called on a timer.
  async function refreshRadar() {
    const map = mapInstance.current
    if (!map) return
    setRadarStatus('loading')
    try {
      const timeMs = await fetchLatestRadarTime()
      const time = new Date(timeMs)
      if (radarLayerRef.current) {
        radarLayerRef.current.setTimeRange(time, time)
      } else {
        radarLayerRef.current = createRadarLayer(time)
        radarLayerRef.current?.addTo(map)
      }
      setRadarTime(time)
      setRadarStatus('ready')
    } catch (err) {
      setRadarStatus('error')
    }
  }

  // Add/remove the radar layer when the toggle flips — same behavior as the
  // pilot Map tab's identical effect: turning on always triggers one fetch,
  // turning off tears the layer down entirely rather than just hiding it.
  useEffect(() => {
    const map = mapInstance.current
    if (!map) return

    if (radarOn) {
      refreshRadar()
    } else if (radarLayerRef.current) {
      map.removeLayer(radarLayerRef.current)
      radarLayerRef.current = null
      setRadarStatus('idle')
      setRadarTime(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [radarOn])

  // Add/remove the sun shadow layer when the toggle flips, and re-point it
  // whenever the time slider moves. Created lazily on first toggle-on.
  useEffect(() => {
    const map = mapInstance.current
    if (!map) return

    if (sunOn) {
      const timeMs = centralDayStartMs() + sunMin * 60000
      if (sunLayerRef.current) {
        sunLayerRef.current.setTime(timeMs)
      } else {
        sunLayerRef.current = createSunShadowLayer(timeMs)
        sunLayerRef.current?.addTo(map)
      }
    } else if (sunLayerRef.current) {
      map.removeLayer(sunLayerRef.current)
      sunLayerRef.current = null
    }
  }, [sunOn, sunMin])

  // Redraw site markers
  useEffect(() => {
    const L = window.L
    const map = mapInstance.current
    const clusterGroup = clusterGroupRef.current
    if (!map || !L || !clusterGroup) return

    if (typeof clusterGroup.clearLayers === 'function') clusterGroup.clearLayers()
    else siteMarkersRef.current.forEach(m => clusterGroup.removeLayer(m))
    siteMarkersRef.current = []
    siteMarkerByIdRef.current = new Map()

    const mapped = visibleSites.filter(s => {
      if (!s.lat || !s.lng) return false
      const assigned = s.pilotApp || []
      // Unassigned sites always show; assigned sites show if at least one of
      // their pilots hasn't been toggled off in the chip strip.
      return assigned.length === 0 || assigned.some(id => !hiddenPilotIds.has(id))
    })
    const toAdd = []
    mapped.forEach(site => {
      // Unassigned sites (no pilot in PILOT_APP) render as a solid black
      // square regardless of status color or a leftover pin icon choice, so
      // they jump out on the admin map as "needs a pilot assigned" — see
      // mapIcons.js siteIconSvg's 'unassigned' case.
      const unassigned = (site.pilotApp || []).length === 0
      const color = unassigned ? '#000000' : pinColorForSite(site)
      const iconType = unassigned ? 'unassigned' : site.pinIcon
      const isNew = isAddedToday(site)
      const marker = L.marker([site.lat, site.lng], { icon: siteIcon(color, iconType, isNew, urgencyBoostPx(site)) })
      const pilotNames = (site.pilotNames || []).join(', ') || 'Unassigned'
      const reflyLine = isReflySite(site) && site.reflyNotes
        ? `<br><em>Refly: ${site.reflyNotes}</em>`
        : ''
      const forecastLine = (site.forecastDate || site.prePost)
        ? `<br>${[site.prePost, site.forecastDate ? formatDateOnly(site.forecastDate) : ''].filter(Boolean).join(' — ')}`
        : ''
      marker.bindTooltip(
        `<strong>${site.siteId || 'Site'}</strong><br>Pilot: ${pilotNames}<br>${site.mapColor || ''}<br>${site.city || ''} ${site.state || ''}${forecastLine}${reflyLine}`,
        { direction: 'top', offset: [0, -8] }
      )
      applyDimToMarker(marker, countActiveFilters(filtersRef.current) > 0 && !matchesMapFilters(site, filtersRef.current))
      marker.__mfSite = site
      // Dimmed (filtered-out) pins ignore taps and don't show hover tooltips.
      marker.on('click', () => { if (marker.__mfDim) return; setSelectedSite(site) })
      marker.on('tooltipopen', () => { if (marker.__mfDim) marker.closeTooltip() })
      toAdd.push(marker)
      siteMarkersRef.current.push(marker)
      siteMarkerByIdRef.current.set(site.id, marker)
    })

    if (typeof clusterGroup.addLayers === 'function') clusterGroup.addLayers(toAdd)
    else toAdd.forEach(m => clusterGroup.addLayer(m))
  }, [visibleSites, hiddenPilotIds])

  // Re-dims the existing site markers when the filters change (new markers pick up the current
  // filters when they're built above), and refreshes cluster bubbles to match.
  useEffect(() => {
    const filtering = countActiveFilters(filters) > 0
    for (const marker of siteMarkersRef.current) {
      applyDimToMarker(marker, filtering && !matchesMapFilters(marker.__mfSite, filters))
    }
    const group = clusterGroupRef.current
    if ((filtering || wasFilteringRef.current) && group && typeof group.refreshClusters === 'function') {
      group.refreshClusters()
    }
    wasFilteringRef.current = filtering
  }, [filters])

  // Redraw pilot markers
  useEffect(() => {
    const L = window.L
    const map = mapInstance.current
    if (!map || !L) return

    pilotMarkersRef.current.forEach(m => m.remove())
    pilotMarkersRef.current = []

    const located = pilots.filter(p => p.lat && p.lng && !hiddenPilotIds.has(p.pilotId))
    located.forEach(p => {
      const marker = L.marker([p.lat, p.lng], { icon: pilotIcon(), zIndexOffset: 500 })
      const ago = timeAgo(p.updatedAt) || 'unknown'
      marker.bindTooltip(
        `<strong>${p.name}</strong>${p.travelDay ? ' (travel day)' : ''}<br>Updated ${ago}`,
        { direction: 'top', offset: [0, -14] }
      )
      marker.addTo(map)
      pilotMarkersRef.current.push(marker)
    })
  }, [pilots, hiddenPilotIds])

  // Fit bounds to everything we have — only once, the first time data loads
  // after this view opens. The 60s auto-refresh below used to re-fit on every
  // single pass (it depended on `asOf`, which changes every refresh), which
  // yanked the map back to the full view and wiped out any pan/zoom the admin
  // had mid-review. `hasFitRef` makes this a one-shot instead; use the
  // "Recenter" button for anything after that.
  useEffect(() => {
    const L = window.L
    const map = mapInstance.current
    if (!map || !L || !asOf || hasFitRef.current) return
    const allPts = [
      ...sites.filter(s => s.lat && s.lng).map(s => [s.lat, s.lng]),
      ...pilots.filter(p => p.lat && p.lng).map(p => [p.lat, p.lng]),
    ]
    if (allPts.length > 0) {
      map.fitBounds(L.latLngBounds(allPts), { padding: [30, 30], maxZoom: 12 })
      hasFitRef.current = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asOf])

  // Manual escape hatch for the one-shot fit above — recenters/refits to
  // whatever's currently visible (respecting the pilot chip strip + Marked
  // Today filter), since auto-refresh no longer does this automatically.
  function recenterMap() {
    const L = window.L
    const map = mapInstance.current
    if (!map || !L) return
    const allPts = [
      ...visibleSites.filter(s => s.lat && s.lng).map(s => [s.lat, s.lng]),
      ...pilots.filter(p => p.lat && p.lng && !hiddenPilotIds.has(p.pilotId)).map(p => [p.lat, p.lng]),
    ]
    if (allPts.length > 0) {
      map.fitBounds(L.latLngBounds(allPts), { padding: [30, 30], maxZoom: 12 })
    }
  }

  // Notes edit from the Admin detail sheet — same field/save path as the pilot
  // app's NotesEditor (api/update-site.js Notes shape), just written straight
  // through since the Admin view isn't offline-first like the pilot app.
  async function handleNotesSave(recordId, rawNotes) {
    // Server appends "- FirstName" and returns the final text; show that.
    const res = await updateSiteNotes(recordId, rawNotes)
    const notes = (res && typeof res.notes === 'string') ? res.notes : rawNotes
    setSites(prev => prev.map(s => s.id === recordId ? { ...s, notes } : s))
    setCollectedSites(prev => prev.map(s => s.id === recordId ? { ...s, notes } : s))
    setSelectedSite(prev => prev?.id === recordId ? { ...prev, notes } : prev)
  }

  // Keep the in-memory copies of a site in step after photos are added/removed
  // from its notes (the upload itself already went straight to Airtable).
  function handleAttachmentsChange(recordId, noteAttachments) {
    setSites(prev => prev.map(s => s.id === recordId ? { ...s, noteAttachments } : s))
    setCollectedSites(prev => prev.map(s => s.id === recordId ? { ...s, noteAttachments } : s))
    setSelectedSite(prev => prev?.id === recordId ? { ...prev, noteAttachments } : prev)
  }

  // Pin icon change from the Admin detail sheet — written straight through to the
  // shared "App Pin Icon" field (same API as the pilot app), so it shows on both
  // the Admin map and the assigned pilot's map. Reverts the pin if the save fails.
  async function handlePinIconChange(recordId, pinIcon) {
    const apply = icon => {
      setSites(prev => prev.map(s => s.id === recordId ? { ...s, pinIcon: icon } : s))
      setCollectedSites(prev => prev.map(s => s.id === recordId ? { ...s, pinIcon: icon } : s))
      setSelectedSite(prev => prev?.id === recordId ? { ...prev, pinIcon: icon } : prev)
    }
    const previous = (sites.find(s => s.id === recordId) || collectedSites.find(s => s.id === recordId) || {}).pinIcon ?? null
    apply(pinIcon)
    try {
      await updateSitePinIcon(recordId, pinIcon)
    } catch (err) {
      apply(previous)
      setError(err.message === 'AUTH_EXPIRED' ? 'Session expired — please log in again.' : (err.message || 'Failed to save pin icon'))
    }
  }

  function togglePilot(pilotId) {
    setHiddenPilotIds(prev => {
      const next = new Set(prev)
      if (next.has(pilotId)) next.delete(pilotId)
      else next.add(pilotId)
      return next
    })
  }

  // Drag-to-scroll thumb for the pilot chip strip's custom slider track. Uses
  // Pointer Events so it works for mouse, pen, or touch alike, though touch
  // users can already swipe the strip directly the way they would on mobile.
  function handlePilotStripThumbPointerDown(e) {
    e.preventDefault()
    e.stopPropagation()
    const strip = pilotStripRef.current
    const track = pilotScrollbarRef.current
    if (!strip || !track) return

    const trackWidth = track.getBoundingClientRect().width
    const maxScroll = strip.scrollWidth - strip.clientWidth
    const startX = e.clientX
    const startScrollLeft = strip.scrollLeft

    function onMove(ev) {
      const dx = ev.clientX - startX
      const deltaScroll = (dx / trackWidth) * strip.scrollWidth
      strip.scrollLeft = Math.min(maxScroll, Math.max(0, startScrollLeft + deltaScroll))
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // Click anywhere on the track itself (not the thumb) to jump straight there.
  function handlePilotStripTrackClick(e) {
    if (e.target !== e.currentTarget) return
    const strip = pilotStripRef.current
    const track = pilotScrollbarRef.current
    if (!strip || !track) return

    const rect = track.getBoundingClientRect()
    const maxScroll = strip.scrollWidth - strip.clientWidth
    const clickFraction = (e.clientX - rect.left) / rect.width
    strip.scrollLeft = Math.min(maxScroll, Math.max(0, clickFraction * strip.scrollWidth - strip.clientWidth / 2))
  }

  function sitesForPilot(pilotId) {
    return visibleSites.filter(s => (s.pilotApp || []).includes(pilotId))
  }

  // Bulk show/hide every pilot in the chip strip (same pilot set the strip itself
  // renders — anyone with at least one assigned site, within the current
  // Marked Today filter if it's on).
  function selectAllPilots() {
    setHiddenPilotIds(new Set())
  }

  function deselectAllPilots() {
    const allIds = pilots.filter(p => sitesForPilot(p.pilotId).length > 0).map(p => p.pilotId)
    setHiddenPilotIds(new Set(allIds))
  }

  // Double-click a chip: select that pilot (filters the site list) and fit the map
  // to their assigned sites plus their own GPS location, so the pilot pin is always
  // in view alongside their sites.
  function selectPilot(pilotId) {
    const willSelect = selectedPilotId !== pilotId
    setSelectedPilotId(willSelect ? pilotId : null)
    if (!willSelect) return

    const L = window.L
    const map = mapInstance.current
    if (!map || !L) return
    const theirSites = sitesForPilot(pilotId).filter(s => s.lat && s.lng)
    const p = pilots.find(x => x.pilotId === pilotId)
    const pts = theirSites.map(s => [s.lat, s.lng])
    if (p && p.lat && p.lng) pts.push([p.lat, p.lng])

    if (pts.length > 0) {
      map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 14 })
    }
  }

  // Base pool for the List view — pilot chip selection applied, before the
  // status filter/sort below. Counts on the filter tabs read from this so they
  // reflect the current pilot selection, same as the tabs' relationship to
  // `sites` in the pilot List view.
  const listSites = selectedPilotId ? sitesForPilot(selectedPilotId) : visibleSites
  const selectedPilotName = pilots.find(p => p.pilotId === selectedPilotId)?.name

  const listCounts = {
    all: listSites.length,
    none: listSites.filter(s => getSiteStatus(s) === 'none').length,
    collected: listSites.filter(s => getSiteStatus(s) === 'collected').length,
    partial: listSites.filter(s => getSiteStatus(s) === 'partial').length,
    mob: listSites.filter(s => getSiteStatus(s) === 'mob').length,
    // Reflys are a status-independent flag (mapColor Refly/Refly Further
    // Coordination Required, or the office REFLY checkbox) — a refly site
    // still buckets as 'none' (Pending) in getSiteStatus above, so this tab
    // filters on isReflySite directly rather than joining the status buckets.
    refly: listSites.filter(isReflySite).length,
  }

  const trimmedQuery = listSearch.trim().toLowerCase()
  const displaySites = sortSites(
    listSites.filter(s => {
      if (statusFilter === 'refly') {
        if (!isReflySite(s)) return false
      } else if (statusFilter !== 'all' && getSiteStatus(s) !== statusFilter) {
        return false
      }
      if (trimmedQuery && !matchesSearch(s, trimmedQuery)) return false
      return true
    }),
    sortKey
  )

  // Map search box — narrows visibleSites (respects the pilot chip-strip
  // filter, so a result always corresponds to a marker actually on the map)
  // using the same field set as the List tab's search above.
  const trimmedMapSearch = mapSearch.trim().toLowerCase()
  const mapSearchResults = trimmedMapSearch
    ? visibleSites.filter(s => s.lat && s.lng && matchesSearch(s, trimmedMapSearch)).slice(0, 8)
    : []

  // Zooms/pans to the picked site and pops its tooltip open to draw the eye
  // to it — Admin's markers are a plain rebuilt array/Map rather than the
  // pilot map's diffed, per-marker-icon-swap structure, so there's no amber
  // highlight ring here, just the zoom + tooltip. Deliberately doesn't open
  // AdminSiteDetail (setSelectedSite) — search should just take you there.
  function handleMapSearchSelect(site) {
    const map = mapInstance.current
    if (map && site.lat && site.lng) {
      map.setView([site.lat, site.lng], Math.max(map.getZoom(), 16))
    }
    const marker = siteMarkerByIdRef.current.get(site.id)
    marker?.openTooltip()
    setMapSearch('')
  }

  return (
    <div className="admin-view">
      <div className="admin-toolbar">
        <div className="admin-toolbar-title">
          Admin — All Pilots
          {asOf && <span className="admin-asof">Refreshed {timeAgo(asOf)}</span>}
          <button className="admin-chip-bulk-btn" onClick={selectAllPilots}>Select All</button>
          <button className="admin-chip-bulk-btn" onClick={deselectAllPilots}>Deselect All</button>
          <button
            className={`admin-chip-bulk-btn ${markedTodayOnly ? 'active' : ''}`}
            onClick={() => setMarkedTodayOnly(v => !v)}
            title="Show only sites a pilot marked today — pilot chips still filter within that"
          >
            Marked Today
          </button>
          <button
            className={`admin-chip-bulk-btn ${collectedRange === 'yesterday' ? 'active' : ''}`}
            onClick={() => setCollectedRange(r => (r === 'yesterday' ? null : 'yesterday'))}
            title="Show only sites in the Airtable 'Collected Yesterday' view"
          >
            {collectedLoading && collectedRange === 'yesterday' ? 'Loading…' : 'Collected Yesterday'}
          </button>
          <button
            className={`admin-chip-bulk-btn ${collectedRange === 'week' ? 'active' : ''}`}
            onClick={() => setCollectedRange(r => (r === 'week' ? null : 'week'))}
            title="Show only sites in the Airtable 'Collected Last 7 Days' view"
          >
            {collectedLoading && collectedRange === 'week' ? 'Loading…' : 'Last 7 Days'}
          </button>
        </div>
        <div className="admin-toolbar-actions">
          <div className="view-toggle admin-mode-toggle">
            <button
              className={`toggle-btn ${mode === 'map' ? 'active' : ''}`}
              onClick={() => setMode('map')}
            >
              Map
            </button>
            <button
              className={`toggle-btn ${mode === 'list' ? 'active' : ''}`}
              onClick={() => setMode('list')}
            >
              List
            </button>
          </div>
          <button className="icon-btn" onClick={recenterMap} title="Recenter map to fit all visible pins">
            ⤢
          </button>
          <button className="icon-btn" onClick={load} disabled={loading} title="Refresh">
            {loading ? '⏳' : '⟳'}
          </button>
        </div>
      </div>

      {error && <div className="sync-error">{error}</div>}

      {/* Pilot chip strip — every pilot with at least one site in the "Verizon vHive
          All for KMLs" view, regardless of preflight status. Tap a chip to show/hide
          that pilot's pin + sites on the map; map pins default to everyone visible. */}
      <div className="admin-pilot-row">
      <div className="filter-tabs admin-pilot-strip" ref={pilotStripRef}>
        {pilots.filter(p => sitesForPilot(p.pilotId).length > 0).map(p => {
          const s = sitesForPilot(p.pilotId)
          const done = s.filter(isSiteDone).length
          const isHidden = hiddenPilotIds.has(p.pilotId)
          return (
            <button
              key={p.pilotId}
              className={`filter-tab admin-pilot-chip ${isHidden ? 'admin-pilot-chip-off' : 'active'} ${selectedPilotId === p.pilotId ? 'admin-pilot-chip-selected' : ''}`}
              onClick={() => togglePilot(p.pilotId)}
              onDoubleClick={() => selectPilot(p.pilotId)}
              style={{ borderColor: colorForPilot(p.pilotId) }}
              title={`${isHidden ? 'Hidden' : 'Visible'} — tap to show/hide, double-tap to center on their sites`}
            >
              <span className="admin-pilot-dot" style={{ background: colorForPilot(p.pilotId) }} />
              {p.name} · {done}/{s.length}
              {!p.hasPreflightToday && <span className="admin-pilot-no-preflight"> (no Preflight)</span>}
            </button>
          )
        })}
      </div>
      {/* Total across the pilots currently selected (chips not dimmed), same done/total
          format as each chip. Pinned to the right of the chip row. */}
      {(() => {
        let doneSum = 0, totalSum = 0
        pilots.filter(p => sitesForPilot(p.pilotId).length > 0 && !hiddenPilotIds.has(p.pilotId)).forEach(p => {
          const s = sitesForPilot(p.pilotId)
          doneSum += s.filter(isSiteDone).length
          totalSum += s.length
        })
        return (
          <div className="admin-pilot-total" title="Total for selected pilots">
            Total · {doneSum}/{totalSum}
          </div>
        )
      })()}
      </div>

      {/* Custom horizontal slider for the pilot chip strip above — the strip's
          native scrollbar is hidden (see .filter-tabs CSS) so on desktop there was
          no visible/draggable way to scroll it, forcing arrow keys that sometimes
          land on the map instead. Only rendered once content actually overflows. */}
      {pilotStripMetrics.scrollWidth > pilotStripMetrics.clientWidth + 1 && (
        <div
          className="admin-pilot-scrollbar"
          ref={pilotScrollbarRef}
          onClick={handlePilotStripTrackClick}
        >
          <div
            className="admin-pilot-scrollbar-thumb"
            style={{
              width: `${Math.max(8, (pilotStripMetrics.clientWidth / pilotStripMetrics.scrollWidth) * 100)}%`,
              left: `${(pilotStripMetrics.scrollLeft / (pilotStripMetrics.scrollWidth - pilotStripMetrics.clientWidth)) * (100 - Math.max(8, (pilotStripMetrics.clientWidth / pilotStripMetrics.scrollWidth) * 100))}%`,
            }}
            onPointerDown={handlePilotStripThumbPointerDown}
          />
        </div>
      )}

      <div
        ref={wrapperRef}
        className={`map-wrapper map-wrapper-searchbar admin-map-wrapper${isFullscreen ? ' map-wrapper-fullscreen' : ''}`}
        style={{ display: mode === 'map' ? 'flex' : 'none' }}
      >
        <div ref={mapRef} className="map-container" />
        <div className="map-search-box">
          <div className="map-search-input-row">
            <input
              type="text"
              inputMode="search"
              className="map-search-input"
              placeholder="Search site ID, FUZE, city…"
              value={mapSearch}
              onChange={e => setMapSearch(e.target.value)}
            />
            {mapSearch && (
              <button
                type="button"
                className="map-search-clear"
                onClick={() => setMapSearch('')}
                aria-label="Clear search"
              >
                ✕
              </button>
            )}
            <FilterButton activeCount={activeFilterCount} onClick={() => setFilterOpen(true)} />
          </div>
          {trimmedMapSearch && (
            <div className="map-search-results">
              {mapSearchResults.length === 0 && (
                <div className="map-search-empty">No sites match your search</div>
              )}
              {mapSearchResults.map(site => (
                <button
                  type="button"
                  key={site.id}
                  className="map-search-result"
                  onClick={() => handleMapSearchSelect(site)}
                >
                  {site.siteId || 'Site'}
                  <span className="map-search-result-sub">
                    {[site.fuzeId ? `FUZE ${site.fuzeId}` : '', [site.city, site.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        <FilterChip activeCount={activeFilterCount} onOpen={() => setFilterOpen(true)} onClear={clearFilters} />
        <FilterSheet
          open={filterOpen}
          onClose={() => setFilterOpen(false)}
          filters={filters}
          setFilters={setFilters}
          onClear={clearFilters}
          sites={visibleSites}
        />
        <button
          className="map-fullscreen-btn"
          onClick={toggleFullscreen}
          title={isFullscreen ? 'Exit full screen' : 'View full screen'}
          aria-label={isFullscreen ? 'Exit full screen' : 'View full screen'}
        >
          {isFullscreen ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 3v3a2 2 0 0 1-2 2H3" />
              <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
              <path d="M3 16h3a2 2 0 0 1 2 2v3" />
              <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
            </svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 3H5a2 2 0 0 0-2 2v3" />
              <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
              <path d="M3 16v3a2 2 0 0 0 2 2h3" />
              <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
            </svg>
          )}
        </button>
        <button
          className={`map-cluster-btn${clustered ? ' active' : ''}`}
          onClick={() => setClustered(v => !v)}
          title={clustered ? 'Turn off pin grouping' : 'Turn on pin grouping'}
          aria-label={clustered ? 'Turn off pin grouping' : 'Turn on pin grouping'}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="9" cy="9" r="4" />
            <circle cx="16" cy="9" r="4" />
            <circle cx="12.5" cy="15" r="4" />
          </svg>
        </button>
        <button
          className={`map-airspace-btn${airspaceOn ? ' active' : ''}`}
          onClick={() => setAirspaceOn(v => !v)}
          title={airspaceOn ? 'Hide FAA airspace (Class B/C/D/Surface E)' : 'Show FAA airspace (Class B/C/D/Surface E)'}
          aria-label={airspaceOn ? 'Hide FAA airspace overlay' : 'Show FAA airspace overlay'}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="12 2 21 7.5 21 16.5 12 22 3 16.5 3 7.5" />
            <circle cx="12" cy="12" r="3.5" />
          </svg>
        </button>
        <button
          className={`map-radar-btn after-airspace${radarOn ? ' active' : ''}`}
          onClick={() => setRadarOn(v => !v)}
          title={radarOn ? 'Hide radar' : 'Show radar'}
          aria-label={radarOn ? 'Hide radar overlay' : 'Show radar overlay'}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <circle cx="12" cy="12" r="5" />
            <circle cx="12" cy="12" r="1" fill="currentColor" />
            <line x1="12" y1="12" x2="18" y2="7" />
          </svg>
        </button>
        <button
          className={`map-sun-btn${sunOn ? ' active' : ''}`}
          onClick={() => { if (!sunOn) setSunMin(currentSunMinute()); setSunOn(v => !v) }}
          title={sunOn ? 'Hide sun check' : 'Show where the sun is bad for level-gimbal collections today'}
          aria-label={sunOn ? 'Hide sun check overlay' : 'Show sun check overlay'}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="4" />
            <line x1="12" y1="2" x2="12" y2="4.5" />
            <line x1="12" y1="19.5" x2="12" y2="22" />
            <line x1="2" y1="12" x2="4.5" y2="12" />
            <line x1="19.5" y1="12" x2="22" y2="12" />
            <line x1="4.9" y1="4.9" x2="6.7" y2="6.7" />
            <line x1="17.3" y1="17.3" x2="19.1" y2="19.1" />
            <line x1="4.9" y1="19.1" x2="6.7" y2="17.3" />
            <line x1="17.3" y1="6.7" x2="19.1" y2="4.9" />
          </svg>
        </button>
        <button
          className={`map-layer-btn${satellite ? ' active' : ''}`}
          onClick={() => setSatellite(v => !v)}
          title={satellite ? 'Switch to street map' : 'Switch to satellite view'}
          aria-label={satellite ? 'Switch to street map' : 'Switch to satellite view'}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
          </svg>
        </button>
        {airspaceOn && (
          <div className="map-airspace-legend admin-airspace-legend">
            {mapZoom < AIRSPACE_MIN_ZOOM
              ? <div className="map-airspace-legend-row">Zoom in to load airspace</div>
              : AIRSPACE_LEGEND.map(item => (
                  <div key={item.key} className="map-airspace-legend-row">
                    <span className={`map-airspace-swatch map-airspace-swatch-${item.key}`} />
                    {item.label}
                  </div>
                ))}
            <div className="map-airspace-legend-row">
              <span className={`map-airspace-swatch map-airspace-swatch-${TFR_LEGEND_ITEM.key}`} />
              {TFR_LEGEND_ITEM.label}
            </div>
          </div>
        )}
        {sunOn && (
          <div className="map-sun-panel">
            <div className="map-sun-head">
              <span className="map-sun-title">Sun check · level gimbal</span>
              <button type="button" className="map-sun-now" onClick={() => setSunMin(currentSunMinute())}>Now</button>
            </div>
            <div className="map-sun-slider-row">
              <input
                type="range"
                min={SUN_SLIDER_MIN}
                max={SUN_SLIDER_MAX}
                step={SUN_SLIDER_STEP}
                value={sunMin}
                onChange={e => setSunMin(Number(e.target.value))}
                aria-label="Time of day (Central)"
              />
              <span className="map-sun-time">{sunMinuteLabel(sunMin)}</span>
            </div>
            <div className="map-sun-legend">
              {SUN_SHADOW_LEGEND.map(item => (
                <div key={item.key} className="map-sun-legend-row">
                  <span className="map-sun-swatch" style={{ background: item.swatch }} />
                  {item.label}
                </div>
              ))}
            </div>
            <div className="map-sun-note">
              Shows where the sun hurts level-gimbal photos at this time today. Collection window is sunrise +2 hrs to sunset −2 hrs. Sun only: terrain and clouds aren&apos;t considered.
            </div>
          </div>
        )}
        {radarOn && (
          <button
            type="button"
            className={`map-radar-legend${radarStatus === 'error' ? ' map-radar-legend-error' : ''}`}
            onClick={refreshRadar}
            disabled={radarStatus === 'loading'}
            title="Tap to refresh radar"
          >
            {radarStatus === 'loading' && 'Loading radar…'}
            {radarStatus === 'error' && 'Radar unavailable — tap to retry'}
            {radarStatus === 'ready' && radarTime && (
              <>Radar as of {formatCentralTime(radarTime)} <span className="map-radar-refresh-icon">⟳</span></>
            )}
          </button>
        )}
      </div>

      {mode === 'list' && (
        <div className="site-list-container admin-site-list">
          <div className="site-search-row">
            <input
              type="text"
              inputMode="search"
              className="site-search-input"
              placeholder="Search site ID, FUZE, city…"
              value={listSearch}
              onChange={e => setListSearch(e.target.value)}
            />
            {listSearch && (
              <button
                type="button"
                className="site-search-clear"
                onClick={() => setListSearch('')}
                aria-label="Clear search"
              >
                ✕
              </button>
            )}
          </div>
          <div className="admin-list-header">
            {selectedPilotId ? (
              <>
                Showing <strong>{selectedPilotName || 'pilot'}</strong> · {displaySites.length} sites
                <button className="admin-list-clear" onClick={() => setSelectedPilotId(null)}>Show all</button>
              </>
            ) : (
              <>All pilots · {displaySites.length} sites</>
            )}
          </div>
          <div className="filter-tabs">
            {[
              { key: 'all', label: `All (${listCounts.all})` },
              { key: 'none', label: `Pending (${listCounts.none})` },
              { key: 'collected', label: `Done (${listCounts.collected})` },
              { key: 'partial', label: `Partial (${listCounts.partial})` },
              { key: 'mob', label: `MOB (${listCounts.mob})` },
              { key: 'refly', label: `Reflys (${listCounts.refly})` },
            ].map(f => (
              <button
                key={f.key}
                className={`filter-tab ${statusFilter === f.key ? 'active' : ''}`}
                onClick={() => setStatusFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
            <select
              className="sort-select"
              value={sortKey}
              onChange={e => setSortKey(e.target.value)}
              title="Sort sites"
              aria-label="Sort sites"
            >
              {SORT_OPTIONS.map(o => (
                <option key={o.key} value={o.key}>Sort: {o.label}</option>
              ))}
            </select>
          </div>
          <div className="site-list">
            {displaySites.length === 0 && (
              <div className="empty-state">{trimmedQuery ? 'No sites match your search' : 'No sites'}</div>
            )}
            {displaySites.map(site => {
              const color = colorForSite(site)
              const pilotNames = (site.pilotNames || []).join(', ') || 'Unassigned'
              return (
                <div key={site.id} className="site-row" onClick={() => setSelectedSite(site)}>
                  <div className="status-dot" style={{ background: color }} />
                  <div className="site-row-info">
                    <div className="site-row-id">{site.siteId || '—'}</div>
                    <div className="site-row-sub">
                      FUZE: {site.fuzeId || '—'} · {site.city || site.state || site.subProject || '—'}
                      {!selectedPilotId && ` · ${pilotNames}`}
                    </div>
                    {isReflySite(site) && site.reflyNotes && (
                      <div className="site-row-refly-notes">🔁 {site.reflyNotes}</div>
                    )}
                    {site.notes && (
                      <div className="site-row-notes-preview">📝 {site.notes}</div>
                    )}
                  </div>
                  <div className="site-row-status" style={{ color }}>
                    {site.mapColor || (site.collectedApp ? 'Collected' : site.partialCollection ? 'Partial' : site.mobFee ? 'MOB Fee' : 'Pending')}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {selectedSite && (
        <AdminSiteDetail site={selectedSite} onClose={() => setSelectedSite(null)} onNotesSave={handleNotesSave} onPinIconChange={handlePinIconChange} onAttachmentsChange={handleAttachmentsChange} />
      )}
    </div>
  )
}

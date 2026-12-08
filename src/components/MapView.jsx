import { useEffect, useRef, useState } from 'react'
import { colorForSite, pinColorForSite, urgencyBoostPx } from '../utils/mapColors'
import { tileLayerFor } from '../utils/mapLayers'
import { makeSiteIcon, quadcopterIcon } from '../utils/mapIcons'
import { createAirspaceLayer, loadTfrLayer, AIRSPACE_LEGEND, TFR_LEGEND_ITEM, AIRSPACE_MIN_ZOOM } from '../utils/airspaceLayer'
import { createRadarLayer, fetchLatestRadarTime } from '../utils/radarLayer'
import { formatCentralTime, isAddedToday } from '../utils/centralTime'
import { formatDateOnly } from '../utils/formatDate'
import { matchesSearch } from '../utils/searchSites'
import { fetchTfrs } from '../utils/api'
import { useMapFilters, matchesMapFilters, countActiveFilters, applyDimToMarker, makeClusterIconCreator } from '../utils/mapFilters'
import { FilterButton, FilterChip, FilterSheet } from './MapFilters'

// A site is flagged "refly" from either the office REFLY checkbox or the Map
// Color already saying so (see mapColors.js MAP_COLOR_NOT_DONE) — same check
// used in SiteList.jsx.
function isReflySite(site) {
  return !!site.refly || site.mapColor === 'Refly' || site.mapColor === 'Refly Further Coordination Required'
}

// Shared by marker creation and the diff check below so both always agree on
// what counts as a "change" worth re-rendering a tooltip for.
function tooltipHtmlFor(site) {
  const reflyLine = isReflySite(site) && site.reflyNotes
    ? `<br><em>Refly: ${site.reflyNotes}</em>`
    : ''
  const forecastLine = (site.forecastDate || site.prePost)
    ? `<br>${[site.prePost, site.forecastDate ? formatDateOnly(site.forecastDate) : ''].filter(Boolean).join(' — ')}`
    : ''
  return `<strong>${site.siteId || 'Site'}</strong><br>FUZE: ${site.fuzeId || '—'}<br>${site.mapColor || ''}<br>${site.city || ''} ${site.state || ''}${forecastLine}${reflyLine}`
}

export default function MapView({ sites, onSelect, highlightedSiteId }) {
  const mapRef = useRef(null)
  const wrapperRef = useRef(null)
  const mapInstance = useRef(null)
  const tileLayerRef = useRef(null)
  // Holds every site marker via leaflet.markercluster so ~3,800+ pins collapse
  // into count bubbles at lower zoom instead of all rendering individually —
  // that per-marker DOM cost is what made panning/zooming sluggish with a
  // pilot's full site list assigned. Falls back to a plain layerGroup (no
  // clustering, but still functional) if the CDN plugin script didn't load.
  // Pilots can also turn clustering off themselves (see `clustered` state)
  // if they'd rather see every pin individually.
  const clusterGroupRef = useRef(null)
  // Keyed by site id so the diff effect below can add/update/remove a single
  // marker without touching the rest (see markersRef.current).
  const markersRef = useRef(new Map())
  const highlightedRef = useRef(null) // site id currently drawn as highlighted, if any
  // The site-id set actually on the map as of the last diff pass — compared
  // against the new set each run so fitBounds only fires when sites were
  // added/removed (reassignment), not on every unrelated field edit.
  const prevIdsRef = useRef(new Set())
  const locateMarkerRef = useRef(null)
  const [locating, setLocating] = useState(false)
  const [locateError, setLocateError] = useState(null)
  const [locationVisible, setLocationVisible] = useState(false)
  const [satellite, setSatellite] = useState(false)
  const [clustered, setClustered] = useState(true)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [airspaceOn, setAirspaceOn] = useState(false)
  const [mapSearch, setMapSearch] = useState('')
  // Structure / due date / status filters — non-matching pins are dimmed (see utils/mapFilters.js).
  // Saved on the device so they survive closing the app. filtersRef lets the marker-build and
  // cluster-icon code read the latest filters without re-running their effects.
  const { filters, setFilters, clearFilters } = useMapFilters('pilot')
  const [filterOpen, setFilterOpen] = useState(false)
  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const wasFilteringRef = useRef(false)
  const activeFilterCount = countActiveFilters(filters)
  const [mapZoom, setMapZoom] = useState(8) // tracked so the airspace effect can gate on AIRSPACE_MIN_ZOOM without relying solely on esri-leaflet's internal zoom handling
  const airspaceLayerRef = useRef(null) // esri-leaflet FeatureLayer, created lazily on first toggle-on
  const tfrLayerRef = useRef(null) // Leaflet GeoJSON layer of current FAA TFRs, created lazily on first toggle-on
  // Radar overlay — off by default, pilot-toggled, and deliberately never
  // auto-refreshing (see refreshRadar below): a stale radar frame left on
  // screen without the pilot asking for a new one is worse than no radar at
  // all for a go/no-go call, so the "as of HH:MM" label is load-bearing, not
  // decorative.
  const [radarOn, setRadarOn] = useState(false)
  const [radarStatus, setRadarStatus] = useState('idle') // idle | loading | ready | error
  const [radarTime, setRadarTime] = useState(null) // Date of the currently-displayed radar frame
  const radarLayerRef = useRef(null) // esri-leaflet ImageMapLayer, created lazily on first toggle-on
  const clusterInitRef = useRef(false) // skips the swap effect on first mount, group is already correct

  // Initialize map once
  useEffect(() => {
    if (mapInstance.current) return

    const L = window.L
    if (!L) return
    const map = L.map(mapRef.current, {
      center: [32.7767, -96.7970],
      zoom: 8,
      zoomControl: true,
      // MarkerClusterGroup.onAdd() reads map.getMaxZoom() the instant it's
      // added below and throws ("Map has no maxZoom specified") if nothing
      // has supplied one yet — the street/satellite tile layer normally
      // would, but that's added a whole effect later, after this one. Set it
      // here (matches STREET_TILE/SATELLITE_TILE's maxZoom in mapLayers.js)
      // so it's never undefined regardless of add order.
      maxZoom: 19,
    })

    mapInstance.current = map

    // Feeds `mapZoom` state below, purely so the airspace effect knows when
    // to add/remove that layer relative to AIRSPACE_MIN_ZOOM — cheap to
    // track for every map regardless of whether airspace is toggled on.
    map.on('zoomend', () => setMapZoom(map.getZoom()))

    // chunkedLoading spreads the initial marker load across animation frames
    // instead of blocking the UI thread when a pilot has thousands of sites.
    // Uses the `clustered` state's initial value (true by default) — the
    // swap effect below takes over from here whenever the toggle changes.
    const clusterGroup = clustered && L.markerClusterGroup
      ? L.markerClusterGroup({ chunkedLoading: true, iconCreateFunction: makeClusterIconCreator(() => filtersRef.current) })
      : L.layerGroup() // graceful fallback if the plugin script hasn't loaded
    clusterGroup.addTo(map)
    clusterGroupRef.current = clusterGroup

    return () => {
      map.remove()
      mapInstance.current = null
      clusterGroupRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Swaps the marker group between clustered and unclustered whenever the
  // pilot flips the grouping toggle — moves every existing marker over to a
  // fresh group instead of rebuilding them, so toggling doesn't refetch or
  // re-diff anything. Skipped on mount since the init effect above already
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

    const allMarkers = Array.from(markersRef.current.values()).map(e => e.marker)
    if (allMarkers.length > 0) {
      if (typeof newGroup.addLayers === 'function') newGroup.addLayers(allMarkers)
      else allMarkers.forEach(m => newGroup.addLayer(m))
    }

    newGroup.addTo(map)
    clusterGroupRef.current = newGroup
  }, [clustered])

  // Whether the *native* browser Fullscreen API is usable at all — computed
  // once. iOS Safari on iPhone reports no support for this (it only
  // implements fullscreen for <video>), so `isFullscreen` below is our own
  // state, driven by the CSS class in index.css (.map-wrapper-fullscreen)
  // instead of depending on the browser actually granting real fullscreen.
  // Where the native API IS available we still opportunistically call it too
  // (see toggleFullscreen), purely for the bonus of hiding the browser
  // chrome — nothing here depends on that call succeeding.
  const nativeFsSupportedRef = useRef(
    typeof document !== 'undefined' && !!(document.fullscreenEnabled || document.webkitFullscreenEnabled)
  )

  // Only reacts to *exiting* native fullscreen unexpectedly (Esc key, browser
  // back gesture) so our own state + button icon stay in sync. Entering is
  // already handled by our own click below, so this won't fight it — and on
  // iPhone it simply never fires since native fullscreen never engages there.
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

  // Leaflet needs an explicit invalidateSize() once the wrapper's on-screen
  // dimensions actually change, since it doesn't observe that on its own.
  // Also locks background scroll while our fixed-position overlay is up, so
  // the page can't bounce-scroll behind it on iOS.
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
    setIsFullscreen(next) // this alone is what actually expands the map — works on every platform

    if (!nativeFsSupportedRef.current) return
    if (next) {
      const el = wrapperRef.current
      const req = el?.requestFullscreen || el?.webkitRequestFullscreen
      req?.call(el)?.catch?.(() => {}) // best-effort chrome-hiding; our own state above already handles the visual expand regardless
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

  // Add/remove the FAA Class B/C/D/Surface-E airspace overlay when the
  // pilot flips the toggle, or when panning/zooming crosses AIRSPACE_MIN_ZOOM
  // in either direction. The FeatureLayer is created once (lazily, on first
  // toggle-on) and just added/removed from the map after that, so toggling
  // off and back on — or zooming in and out — doesn't re-fetch anything
  // already cached. Gating on `mapZoom` here (in addition to the layer's own
  // minZoom option) is what actually stops the slow-to-render, zoomed-out
  // case: below AIRSPACE_MIN_ZOOM the layer is removed from the map
  // entirely rather than left attached and relying on esri-leaflet alone to
  // suppress its queries.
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
  // the radar layer at it — creates the layer lazily on first call, updates
  // its pinned time via setTimeRange() on every call after that. Never
  // called on a timer; only from the toggle-on effect below and the pilot's
  // own tap on the "Radar as of HH:MM" chip, so the displayed frame only
  // ever moves when the pilot asks it to.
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

  // Add/remove the radar layer when the pilot flips its toggle. Turning it
  // on always triggers one fetch (via refreshRadar) so the frame shown is
  // never older than "whenever it was last turned on"; turning it off tears
  // the layer down entirely rather than just hiding it, so a stale frame
  // can't linger in memory only to reappear un-refreshed next time.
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

  // Restyles the previously-highlighted marker back to normal and the newly
  // highlighted one to the amber-ring icon with its tooltip pinned open.
  // Called whenever `highlightedSiteId` itself changes (tapping a pin) —
  // deliberately NOT a dependency of the marker-diff effect above, so tapping
  // a pin never re-fits/re-centers or re-diffs the map. The diff effect keeps
  // any already-highlighted marker's icon correct on its own (see
  // `isHighlighted` checks above) if that marker's data changes.
  function applyHighlight(id) {
    const prevId = highlightedRef.current
    if (prevId && prevId !== id) {
      const prevEntry = markersRef.current.get(prevId)
      if (prevEntry) {
        prevEntry.marker.setIcon(prevEntry.baseIcon)
        prevEntry.marker.unbindTooltip()
        prevEntry.marker.bindTooltip(prevEntry.tooltipHtml, { direction: 'top', offset: [0, -8] })
      }
    }
    if (id) {
      const entry = markersRef.current.get(id)
      if (entry) {
        entry.marker.setIcon(entry.highlightIcon)
        entry.marker.unbindTooltip()
        entry.marker.bindTooltip(entry.tooltipHtml, { direction: 'top', offset: [0, -8], permanent: true })
        entry.marker.openTooltip()
      }
    }
    highlightedRef.current = id
  }

  // Update markers when sites change — diffs against the previous marker set
  // instead of tearing down and rebuilding all ~3,800+ pins on every update.
  // Almost every pilot action (marking collected, notes, pin icon) replaces
  // the `sites` array reference even though only one site actually changed,
  // so a full rebuild here was the main cause of the sluggish map — now only
  // markers that are new, removed, or actually different get touched.
  useEffect(() => {
    const L = window.L
    const map = mapInstance.current
    const clusterGroup = clusterGroupRef.current
    if (!map || !L || !clusterGroup) return

    // Bulk add/remove — MarkerClusterGroup.addLayer()/removeLayer() rebuild
    // its spatial index on every single call, so calling either one-by-one in
    // a loop over ~3,800 sites is what actually froze the app on first load.
    // addLayers()/removeLayers() do the same work as one batch (and, with
    // chunkedLoading above, spread it across animation frames). Plain
    // L.layerGroup() — the no-plugin fallback — only has the singular
    // methods, so fall back to the loop there.
    const bulkAdd = typeof clusterGroup.addLayers === 'function'
      ? layers => clusterGroup.addLayers(layers)
      : layers => layers.forEach(l => clusterGroup.addLayer(l))
    const bulkRemove = typeof clusterGroup.removeLayers === 'function'
      ? layers => clusterGroup.removeLayers(layers)
      : layers => layers.forEach(l => clusterGroup.removeLayer(l))

    try {
      const mapped = sites.filter(s => s.lat && s.lng)
      const newIds = new Set(mapped.map(s => s.id))

      // Drop markers whose site no longer belongs on the map (reassigned to
      // another pilot, lost its coordinates, etc.)
      const toRemove = []
      for (const [id, entry] of markersRef.current) {
        if (!newIds.has(id)) {
          toRemove.push(entry.marker)
          markersRef.current.delete(id)
          if (highlightedRef.current === id) highlightedRef.current = null
        }
      }
      if (toRemove.length > 0) bulkRemove(toRemove)

      const toAdd = []

      mapped.forEach(site => {
        const color = pinColorForSite(site)
        const isNew = isAddedToday(site)
        const boost = urgencyBoostPx(site)
        const iconSig = `${color}::${site.pinIcon || ''}::${isNew}::${boost}`
        const tooltipHtml = tooltipHtmlFor(site)
        const isHighlighted = highlightedRef.current === site.id
        const existing = markersRef.current.get(site.id)

        if (!existing) {
          const baseIcon = makeSiteIcon(color, site.pinIcon, 24, false, isNew, boost)
          const highlightIcon = makeSiteIcon(color, site.pinIcon, 24, true, isNew, boost)
          const marker = L.marker([site.lat, site.lng], { icon: isHighlighted ? highlightIcon : baseIcon })
          applyDimToMarker(marker, countActiveFilters(filtersRef.current) > 0 && !matchesMapFilters(site, filtersRef.current))
          const entry = { marker, baseIcon, highlightIcon, tooltipHtml, iconSig, lat: site.lat, lng: site.lng, currentSite: site }

          // Closes over `entry` (stable object reference), not `site` — so as
          // the diff updates entry.currentSite on later passes, a click always
          // reports the latest data without needing to rebind the listener.
          // Dimmed (filtered-out) pins ignore taps and don't show hover tooltips, unless
          // the pilot jumped to one via search (highlighted).
          marker.on('click', () => { if (marker.__mfDim) return; onSelect(entry.currentSite) })
          marker.on('tooltipopen', () => {
            if (marker.__mfDim && highlightedRef.current !== entry.currentSite.id) marker.closeTooltip()
          })
          marker.bindTooltip(tooltipHtml, isHighlighted
            ? { direction: 'top', offset: [0, -8], permanent: true }
            : { direction: 'top', offset: [0, -8] })

          toAdd.push(marker)
          markersRef.current.set(site.id, entry)
          return
        }

        existing.currentSite = site

        if (existing.lat !== site.lat || existing.lng !== site.lng) {
          existing.marker.setLatLng([site.lat, site.lng])
          existing.lat = site.lat
          existing.lng = site.lng
        }

        if (existing.iconSig !== iconSig) {
          existing.baseIcon = makeSiteIcon(color, site.pinIcon, 24, false, isNew, boost)
          existing.highlightIcon = makeSiteIcon(color, site.pinIcon, 24, true, isNew, boost)
          existing.iconSig = iconSig
          existing.marker.setIcon(isHighlighted ? existing.highlightIcon : existing.baseIcon)
        }

        if (existing.tooltipHtml !== tooltipHtml) {
          existing.tooltipHtml = tooltipHtml
          existing.marker.unbindTooltip()
          existing.marker.bindTooltip(tooltipHtml, isHighlighted
            ? { direction: 'top', offset: [0, -8], permanent: true }
            : { direction: 'top', offset: [0, -8] })
          if (isHighlighted) existing.marker.openTooltip()
        }
      })

      if (toAdd.length > 0) bulkAdd(toAdd)

      // Only re-fit the viewport when the actual set of sites on the map
      // changed (assignment/reassignment) — not on every unrelated field edit,
      // so the map doesn't jump/re-zoom every time a pilot taps a status button.
      const prevIds = prevIdsRef.current
      let idsChanged = prevIds.size !== newIds.size
      if (!idsChanged) {
        for (const id of newIds) {
          if (!prevIds.has(id)) { idsChanged = true; break }
        }
      }
      prevIdsRef.current = newIds

      if (idsChanged && mapped.length > 0) {
        const bounds = L.latLngBounds(mapped.map(s => [s.lat, s.lng]))
        map.fitBounds(bounds, { padding: [30, 30], maxZoom: 13 })
      }
    } catch (err) {
      // A bad record or a Leaflet edge case shouldn't be able to take down
      // the whole app (this effect previously had no guard at all) — log it
      // and leave whatever markers already rendered in place instead.
      console.error('MapView: failed to update markers', err)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sites, onSelect])

  // Highlight changes on their own — tapping a different pin — restyle just
  // the two affected markers without rebuilding the rest or moving the map.
  useEffect(() => {
    applyHighlight(highlightedSiteId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightedSiteId])

  // Re-dims every pin whenever the filters change or a site's data changes (e.g. a pilot just
  // marked one Collected). Runs after the marker diff effect above, so entry.currentSite is
  // already up to date. Cluster bubbles are refreshed so their counts/fade match.
  useEffect(() => {
    const filtering = countActiveFilters(filters) > 0
    for (const entry of markersRef.current.values()) {
      applyDimToMarker(entry.marker, filtering && !matchesMapFilters(entry.currentSite, filters))
    }
    const group = clusterGroupRef.current
    if ((filtering || wasFilteringRef.current) && group && typeof group.refreshClusters === 'function') {
      group.refreshClusters()
    }
    wasFilteringRef.current = filtering
  }, [filters, sites])

  function hideLocation() {
    if (locateMarkerRef.current) {
      locateMarkerRef.current.remove()
      locateMarkerRef.current = null
    }
    setLocationVisible(false)
  }

  // Toggle button: tap to show your location, tap again to hide it. The hide
  // side is the pilots' own escape hatch for when their location dot sits on
  // top of a site pin they need to tap — reported from the field: a pilot
  // couldn't mark a site because her own location marker was covering it.
  // This only affects this pilot's own Map tab — the Admin view's live pilot
  // markers are separate and keep showing regardless.
  function handleLocate() {
    if (locationVisible) {
      hideLocation()
      return
    }

    if (!navigator.geolocation) {
      setLocateError('GPS not available')
      return
    }
    setLocating(true)
    setLocateError(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords
        const L = window.L
        const map = mapInstance.current
        if (!map || !L) return

        // Remove previous locate marker
        if (locateMarkerRef.current) {
          locateMarkerRef.current.remove()
        }

        // Place quadcopter marker at current location
        const marker = L.marker([latitude, longitude], { icon: quadcopterIcon(), zIndexOffset: 1000 })
        marker.bindTooltip('You are here', { permanent: false, direction: 'top', offset: [0, -8] })
        marker.addTo(map)
        locateMarkerRef.current = marker

        // Pan to location at a reasonable zoom
        map.setView([latitude, longitude], Math.max(map.getZoom(), 13))
        setLocating(false)
        setLocationVisible(true)
      },
      (err) => {
        setLocating(false)
        setLocateError('Unable to get location')
        setTimeout(() => setLocateError(null), 3000)
      },
      { enableHighAccuracy: true, timeout: 10000 }
    )
  }

  // Map search box — narrows to sites with coordinates using the same field
  // set as SiteList's search (Site ID, FUZE ID, city, state, sub project,
  // address), capped so a broad query (e.g. a common city) doesn't dump
  // hundreds of rows into the dropdown.
  const trimmedMapSearch = mapSearch.trim().toLowerCase()
  const mapSearchResults = trimmedMapSearch
    ? sites.filter(s => s.lat && s.lng && matchesSearch(s, trimmedMapSearch)).slice(0, 8)
    : []

  // Zooms/pans to the picked site and highlights its pin the same way tapping
  // it would (amber ring + pinned-open tooltip via applyHighlight) — but
  // deliberately does NOT call onSelect, so the detail sheet stays closed
  // (search should just take you there, not also pop the sheet).
  function handleSearchSelect(site) {
    const map = mapInstance.current
    if (map && site.lat && site.lng) {
      map.setView([site.lat, site.lng], Math.max(map.getZoom(), 16))
    }
    applyHighlight(site.id)
    setMapSearch('')
  }

  return (
    <div ref={wrapperRef} className={`map-wrapper map-wrapper-searchbar${isFullscreen ? ' map-wrapper-fullscreen' : ''}`}>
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
                onClick={() => handleSearchSelect(site)}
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
        sites={sites}
      />
      <button
        className={`map-fullscreen-btn`}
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
        className={`map-cluster-btn with-locate${clustered ? ' active' : ''}`}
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
        className={`map-airspace-btn with-locate${airspaceOn ? ' active' : ''}`}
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
        className={`map-radar-btn with-locate${radarOn ? ' active' : ''}`}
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
        className={`map-layer-btn with-locate${satellite ? ' active' : ''}`}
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
      <button
        className={`map-locate-btn${locating ? ' locating' : ''}${locationVisible ? ' active' : ''}`}
        onClick={handleLocate}
        title={locationVisible ? 'Hide my location' : 'Show my location'}
        aria-label={locationVisible ? 'Hide my location on the map' : 'Show my location on the map'}
      >
        {locating ? (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <circle cx="12" cy="12" r="10" strokeOpacity="0.3"/>
            <path d="M12 2 A10 10 0 0 1 22 12" strokeLinecap="round"/>
          </svg>
        ) : (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <circle cx="12" cy="12" r="3" fill="currentColor"/>
            <circle cx="12" cy="12" r="8"/>
            <line x1="12" y1="2" x2="12" y2="4"/>
            <line x1="12" y1="20" x2="12" y2="22"/>
            <line x1="2" y1="12" x2="4" y2="12"/>
            <line x1="20" y1="12" x2="22" y2="12"/>
          </svg>
        )}
      </button>
      {locateError && (
        <div className="map-locate-error">{locateError}</div>
      )}
      {airspaceOn && (
        <div className="map-airspace-legend">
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
  )
}

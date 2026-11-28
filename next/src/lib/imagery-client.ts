'use client'

import { useEffect, useState } from 'react'
import { DEMO_MODE } from './demo'

/** What `GET /api/map/imagery` answers when Google imagery is configured. See lib/imagery.ts. */
export interface Imagery {
  provider: 'google'
  tiles: string
  viewport: string
  tileSize: number
  expiresAt: string
}

let pending: Promise<Imagery | null> | null = null

/**
 * Asks the server once per page load which imagery to draw; null means Esri, the default.
 *
 * Plain same-origin `fetch` rather than `api()`: that helper sends the browser to /login on a 401,
 * and a background question about basemaps must never navigate anyone anywhere. Any failure is
 * simply "no Google imagery".
 */
export function loadImagery(): Promise<Imagery | null> {
  if (DEMO_MODE) return Promise.resolve(null)
  pending ??= fetch('/api/map/imagery', { cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return null
      const body = (await res.json()) as Partial<Imagery> & { provider?: string | null }
      return body.provider === 'google' && body.tiles && body.viewport ? (body as Imagery) : null
    })
    .catch(() => null)
    .then((imagery) => {
      // Do not pin a failure for the life of the page: the next map to mount asks again.
      if (!imagery) pending = null
      return imagery
    })
  return pending
}

export function useImagery(): Imagery | null {
  const [imagery, setImagery] = useState<Imagery | null>(null)
  useEffect(() => {
    let live = true
    void loadImagery().then((i) => {
      if (live) setImagery(i)
    })
    return () => {
      live = false
    }
  }, [])
  return imagery
}

export interface ViewportInfo {
  /** The attribution Google requires for the area on screen, shown in full beside "Google Maps". */
  copyright: string
  /** The deepest zoom with real imagery anywhere in the view, or null when Google did not say. */
  maxZoom: number | null
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Google's viewport information for a view: its attribution and the deepest real zoom. */
export async function fetchViewport(
  imagery: Imagery,
  bounds: { north: number; south: number; east: number; west: number },
  zoom: number,
  signal?: AbortSignal,
): Promise<ViewportInfo> {
  const params = new URLSearchParams({
    zoom: String(clamp(Math.round(zoom), 0, 22)),
    // The endpoint wants latitudes inside (-90, 90) and longitudes inside (-180, 180).
    north: String(clamp(bounds.north, -89.9999, 89.9999)),
    south: String(clamp(bounds.south, -89.9999, 89.9999)),
    east: String(clamp(bounds.east, -179.9999, 179.9999)),
    west: String(clamp(bounds.west, -179.9999, 179.9999)),
  })
  const res = await fetch(`${imagery.viewport}&${params}`, { signal })
  if (!res.ok) throw new Error(`Map Tiles viewport request failed (${res.status})`)
  const body = (await res.json()) as { copyright?: string; maxZoomRects?: { maxZoom?: number }[] }
  const zooms = (body.maxZoomRects ?? []).map((r) => Number(r.maxZoom)).filter(Number.isFinite)
  // The smallest maximum over everything in view: past it some tile on screen would not exist.
  return { copyright: body.copyright ?? '', maxZoom: zooms.length ? Math.min(...zooms) : null }
}

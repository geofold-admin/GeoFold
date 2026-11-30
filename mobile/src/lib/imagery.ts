import { useEffect, useState } from 'react';

import { api } from './api';
import { DEMO_MODE } from './config';
import { readJsonSync, writeJsonSync } from './kv';

/**
 * Which satellite imagery the map draws: Google's, through the official Map Tiles API, when the
 * server hands it out, and Esri World Imagery otherwise.
 *
 * The server decides (`GET /api/map/imagery`, next/src/lib/imagery.ts), so imagery can be switched
 * on, off or re-keyed without a new APK. Every failure here (offline, an older server, no key
 * configured, Google refusing the key) means "no Google imagery", and the map draws Esri as it
 * always has.
 *
 * Google's terms, which the map keeps: "Google Maps" and the copyright for the area on screen stay
 * visible while its tiles are drawn; tiles are never downloaded for offline use (the offline areas
 * hold the street map only); and the imagery is not for tracing or digitising features.
 */

export interface Imagery {
  provider: 'google';
  /** Tile URL template in `{z}/{x}/{y}` order, session and key already in the query string. */
  tiles: string;
  /** Viewport-information URL; append `&zoom=&north=&south=&east=&west=`. */
  viewport: string;
  tileSize: number;
  /** When the session runs out, ISO 8601. */
  expiresAt: string;
}

export interface ViewportInfo {
  /** Google's attribution for the area on screen, shown in full beside "Google Maps". */
  copyright: string;
  /** The deepest zoom with real imagery anywhere in view, or null when Google did not say. */
  maxZoom: number | null;
}

const KEY = 'geofold.imagery';

/** Ask again this long before the session runs out. */
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;

const fresh = (imagery: Imagery | null): imagery is Imagery =>
  !!imagery && Date.parse(imagery.expiresAt) - Date.now() > RENEW_BEFORE_MS;

// Kept on the phone, so the map opens on the same imagery offline and before the first answer.
let current: Imagery | null = (() => {
  const saved = readJsonSync<Imagery>(KEY);
  return saved && Date.parse(saved.expiresAt) > Date.now() ? saved : null;
})();
let asking: Promise<Imagery | null> | null = null;

export function loadImagery(): Promise<Imagery | null> {
  if (DEMO_MODE) return Promise.resolve(null);
  if (fresh(current)) return Promise.resolve(current);

  asking ??= api<Partial<Imagery> & { provider?: string | null }>('/api/map/imagery', { cache: 'none' })
    .then((body) => {
      const next = body.provider === 'google' && body.tiles && body.viewport && body.expiresAt ? (body as Imagery) : null;
      // An answer of "none" switches Google off here too: the server is the one that decides.
      current = next;
      writeJsonSync(KEY, next);
      return next;
    })
    // Offline or an older server: keep a saved session while it lasts, otherwise draw Esri.
    .catch(() => (current && Date.parse(current.expiresAt) > Date.now() ? current : null))
    .finally(() => {
      asking = null;
    });
  return asking;
}

export function useImagery(): Imagery | null {
  const [imagery, setImagery] = useState<Imagery | null>(current);
  useEffect(() => {
    let live = true;
    void loadImagery().then((next) => {
      if (live) setImagery(next);
    });
    return () => {
      live = false;
    };
  }, []);
  return imagery;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Google's viewport information for a view: the attribution to show, and the deepest zoom that has
 * real imagery everywhere in it. `bounds` is MapLibre's `[west, south, east, north]`.
 */
export async function fetchViewport(
  imagery: Imagery,
  bounds: readonly [number, number, number, number] | number[],
  zoom: number,
  signal?: AbortSignal,
): Promise<ViewportInfo> {
  const [west, south, east, north] = bounds;
  const query = [
    `zoom=${clamp(Math.round(zoom), 0, 22)}`,
    // The endpoint wants latitudes inside (-90, 90) and longitudes inside (-180, 180).
    `north=${clamp(north, -89.9999, 89.9999)}`,
    `south=${clamp(south, -89.9999, 89.9999)}`,
    `east=${clamp(east, -179.9999, 179.9999)}`,
    `west=${clamp(west, -179.9999, 179.9999)}`,
  ].join('&');
  const res = await fetch(`${imagery.viewport}&${query}`, { signal });
  if (!res.ok) throw new Error(`Map Tiles viewport request failed (${res.status})`);
  const body = (await res.json()) as { copyright?: string; maxZoomRects?: { maxZoom?: number }[] };
  const zooms = (body.maxZoomRects ?? []).map((r) => Number(r.maxZoom)).filter(Number.isFinite);
  // The smallest maximum over everything in view: past it, some tile on screen would not exist.
  return { copyright: body.copyright ?? '', maxZoom: zooms.length ? Math.min(...zooms) : null };
}

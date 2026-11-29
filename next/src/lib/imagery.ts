/**
 * Google satellite imagery through the official Map Tiles API, handed to the web map and the mobile
 * app as a tile URL. It is newer and goes deeper than Esri World Imagery over rural Indonesia,
 * where Esri stops at z18 with years-old scenes.
 *
 * SWITCHED BY THE SERVER, NOT THE APP. The key lives only in this deployment's environment
 * (`GOOGLE_MAP_TILES_API_KEY`). Both clients ask `GET /api/map/imagery` and draw Esri whenever the
 * answer is `{ provider: null }`, so imagery can be turned on, off or re-keyed without shipping a
 * new APK. Unset, nothing anywhere changes.
 *
 * THE KEY DOES REACH THE CLIENT, by design of the API: the renderer fetches tiles straight from
 * Google, and every tile request carries the key as a query parameter. What bounds the exposure is
 * how the key is made: restricted to the Map Tiles API alone, with a daily quota cap set in the
 * Cloud console, so a key lifted from a page can cost at most that cap. The endpoint handing it out
 * requires a signed-in user.
 *
 * SESSIONS. Each tile request names a session, a set of display options created by one POST and
 * valid for about two weeks. Google allows one session to be shared by every client, so this keeps
 * one per server instance and renews it a day before it runs out.
 *
 * POLICY THE CLIENTS MUST KEEP (developers.google.com/maps/documentation/tile/policies):
 *   - show "Google Maps" (the logo, or the words where space is short) plus the `copyright` string
 *     the viewport endpoint returns for the area on screen, kept current as the map moves;
 *   - no prefetching, bulk download or offline storage of tiles (HTTP cache headers only);
 *   - no tracing or digitising features from the imagery.
 */

const CREATE_SESSION = 'https://tile.googleapis.com/v1/createSession'
const TILES = 'https://tile.googleapis.com/v1/2dtiles/{z}/{x}/{y}'
const VIEWPORT = 'https://tile.googleapis.com/tile/v1/viewport'

/** Renew this long before Google's expiry, so no client is handed a session about to lapse. */
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000

export interface Imagery {
  provider: 'google'
  /** Tile URL template in `{z}/{x}/{y}` order, with the session and key already in the query. */
  tiles: string
  /**
   * Viewport-information URL. Append `&zoom=&north=&south=&east=&west=`; it answers `copyright`
   * (the attribution to show) and `maxZoomRects` (the deepest real zoom per area).
   */
  viewport: string
  tileSize: number
  /** When the session runs out, ISO 8601. Clients ask again before then. */
  expiresAt: string
}

interface Session {
  token: string
  expiresAt: number
  tileSize: number
}

let session: Session | null = null
let creating: Promise<Session> | null = null

async function createSession(key: string): Promise<Session> {
  const res = await fetch(`${CREATE_SESSION}?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Satellite with the roadmap layer, not as an overlay: Google's "hybrid", imagery with roads
    // and place names, which is how a surveyor finds a site by eye. Indonesian labels and region,
    // so names and borders follow the country the app is used in.
    body: JSON.stringify({
      mapType: 'satellite',
      language: 'id-ID',
      region: 'ID',
      layerTypes: ['layerRoadmap'],
      overlay: false,
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300)
    throw new Error(`Map Tiles createSession failed (${res.status}): ${detail}`)
  }
  const body = (await res.json()) as { session?: string; expiry?: string; tileWidth?: number }
  if (!body.session) throw new Error('Map Tiles createSession returned no session token')

  // `expiry` is seconds since the epoch, as a string. Distrust anything that is not in the future.
  const expiry = Number(body.expiry) * 1000
  return {
    token: body.session,
    expiresAt: Number.isFinite(expiry) && expiry > Date.now() ? expiry : Date.now() + 13 * 24 * 60 * 60 * 1000,
    tileSize: body.tileWidth ?? 256,
  }
}

/** The imagery to draw, or null when no key is configured. Throws when Google refuses the key. */
export async function googleImagery(): Promise<Imagery | null> {
  const key = process.env.GOOGLE_MAP_TILES_API_KEY?.trim()
  if (!key) return null

  if (!session || session.expiresAt - Date.now() < RENEW_BEFORE_MS) {
    // Concurrent first requests share one createSession call.
    creating ??= createSession(key).finally(() => {
      creating = null
    })
    session = await creating
  }

  const query = `session=${encodeURIComponent(session.token)}&key=${encodeURIComponent(key)}`
  return {
    provider: 'google',
    tiles: `${TILES}?${query}`,
    viewport: `${VIEWPORT}?${query}`,
    tileSize: session.tileSize,
    expiresAt: new Date(session.expiresAt).toISOString(),
  }
}

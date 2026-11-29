import { NextResponse } from 'next/server'
import { getUserId, unauthorized } from '@/lib/auth'
import { googleImagery } from '@/lib/imagery'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

/**
 * Which satellite imagery the map should draw, for the web map and the mobile app alike.
 * `{ provider: null }` means Esri World Imagery, the default. See lib/imagery.ts.
 */
export async function GET(req: Request) {
  const userId = await getUserId(req)
  if (!userId) return unauthorized()

  try {
    const imagery = await googleImagery()
    return NextResponse.json(imagery ?? { provider: null }, { headers: NO_STORE })
  } catch (e) {
    // A wrong key, the API not enabled, Google unreachable: the maps fall back to Esri instead of
    // breaking, and the reason goes to the function log where it can be read.
    console.error('[map/imagery]', e instanceof Error ? e.message : e)
    return NextResponse.json({ provider: null, error: 'imagery_unavailable' }, { headers: NO_STORE })
  }
}

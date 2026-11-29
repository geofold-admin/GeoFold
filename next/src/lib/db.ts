import postgres from 'postgres'

// Single pooled connection to the same Supabase Postgres the .NET app migrated. Discrete env vars
// avoid URL-encoding the password (it contains special characters).
declare global {
  // eslint-disable-next-line no-var
  var _sql: ReturnType<typeof postgres> | undefined
}

/* TRANSACTION MODE, ALWAYS, ON SUPABASE'S POOLER.

   Supavisor (`*.pooler.supabase.com`) answers on two ports with very different limits:

   - 5432, SESSION mode: every client connection pins a real Postgres connection for as long as it
     stays open, and this project's pool holds 15. postgres.js keeps idle connections open by
     default, so each warm Vercel instance sat on up to `max` of them; three warm instances filled
     the pool and every further query failed at the handshake with
     "(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to
     pool_size: 15". That was the site-wide 500s of 2026-11-28, 12:10–12:20 UTC (supavisor logs:
     app_name postgres.js, mode session, peer 3.35.26.4 — Vercel's Seoul egress).
   - 6543, TRANSACTION mode: a real connection is lent for one transaction and returned at
     COMMIT, so hundreds of client connections share the same 15. That is the mode serverless
     needs, and the one this module was written for: `prepare: false`, no LISTEN, no session-level
     SET, only transaction-scoped advisory locks (pg_advisory_xact_lock), transactions only through
     sql.begin — all of which transaction mode supports.

   The port is therefore forced for a Supavisor host rather than read from DB_PORT: a deployment
   whose DB_PORT says 5432 (or is unset, which used to default to 5432) is exactly the
   misconfiguration that took the site down, and nothing in this app works better in session
   mode. Any other host — a local Postgres, a direct connection — still takes DB_PORT. */
const host = process.env.DB_HOST
const onSupavisor = !!host && /\.pooler\.supabase\.com$/i.test(host)
const port = onSupavisor ? 6543 : Number(process.env.DB_PORT ?? 5432)

const sql =
  global._sql ??
  postgres({
    host,
    port,
    database: process.env.DB_NAME,
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ssl: 'require',
    prepare: false,
    max: 5,
    // Hand idle client connections back instead of holding them for the life of the instance.
    // A frozen serverless instance cannot use them anyway, and in either pooler mode they still
    // count against the pooler's client limit.
    idle_timeout: 20,
    // Fail a request in seconds rather than hanging the function to its timeout when the pooler
    // is unreachable or saturated.
    connect_timeout: 10,
  })

if (process.env.NODE_ENV !== 'production') global._sql = sql

export default sql

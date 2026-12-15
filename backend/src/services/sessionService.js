/**
 * Browser sessions: short-lived access JWTs plus a rotating refresh token cookie.
 *
 * Layer: service. The refresh token lives only in an httpOnly, SameSite=Lax cookie
 * scoped to `/api/auth`, so page scripts can never read it; the database keeps only
 * its SHA-256 hash. Each refresh rotates the token. Presenting an already-rotated
 * token is treated as theft and revokes every session for that user, unless the new
 * token was never used (the response was lost, common in the apps; see `rotateSession`).
 */

import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { parse as parseCookies } from 'cookie'
import cron from 'node-cron'
import { query, withTransaction } from '../../config/postgres.js'
import { withJobLock } from '../utils/jobLock.js'

export const REFRESH_COOKIE = 'al_refresh'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const ACCESS_TOKEN_TTL = '15m'

/**
 * @param {string} token
 * @returns {string}
 */
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

/**
 * Cookie attributes shared by set and clear (they must match to clear).
 * @returns {import('express').CookieOptions}
 */
function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/auth',
  }
}

/**
 * Sign a 15-minute access JWT (HS256).
 * @param {string} userId
 * @returns {string}
 */
export function signAccessToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, {
    expiresIn: ACCESS_TOKEN_TTL,
    algorithm: 'HS256',
  })
}

/**
 * Refresh token from the request cookie, if any.
 * @param {import('express').Request} req
 * @returns {string | null}
 */
function readRefreshCookie(req) {
  const cookies = parseCookies(req.headers.cookie || '')
  return cookies[REFRESH_COOKIE] || null
}

/**
 * Store a new refresh token for `userId`.
 * @param {string} userId
 * @returns {Promise<string>} The token, for the cookie.
 */
async function insertRefreshToken(userId) {
  const token = crypto.randomBytes(48).toString('base64url')
  await query(
    `INSERT INTO refresh_tokens (token, user_id, expires_at)
     VALUES ($1, $2, $3)`,
    [hashToken(token), userId, new Date(Date.now() + SESSION_TTL_MS)],
  )
  return token
}

/**
 * @param {import('express').Response} res
 * @param {string} token
 */
function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_TTL_MS })
}

/**
 * Start a session: set the refresh cookie and return an access token.
 * @param {import('express').Response} res
 * @param {string} userId
 * @returns {Promise<string>} Access JWT for the response body.
 */
export async function startSession(res, userId) {
  setRefreshCookie(res, await insertRefreshToken(userId))
  return signAccessToken(userId)
}

/** A rotated token seen again within this window is a multi-tab race, not theft. */
const ROTATION_GRACE_MS = 60 * 1000

// `withdrawn`: issued by a rotation whose response was judged lost (see `rotateSession`);
// only those expire the moment they are revoked. Compared in SQL because node-postgres
// reads timestamps as millisecond Dates and Postgres keeps microseconds.
const TOKEN_COLUMNS = `id, user_id, expires_at, is_revoked, revoked_at,
  (is_revoked AND expires_at <= revoked_at) AS withdrawn`

/**
 * Revoke `row` and issue its successor in the current transaction. Both use the
 * transaction's `now()`, so the successor's `created_at` equals `row.revoked_at`:
 * that is how `findSuccessor` links them without a column for it.
 * @param {{ id: string, user_id: string }} row
 * @returns {Promise<{ rotated: string, userId: string }>} The new token.
 */
async function rotateRow(row) {
  await query(`UPDATE refresh_tokens SET is_revoked = true, revoked_at = now() WHERE id = $1`, [
    row.id,
  ])
  return { rotated: await insertRefreshToken(row.user_id), userId: String(row.user_id) }
}

/**
 * The token issued when `row` was rotated, if it was rotated since rotations began
 * linking them (older rows, and sign-outs, have none).
 * @param {{ id: string, user_id: string, revoked_at: Date | null }} row
 */
async function findSuccessor(row) {
  if (!row.revoked_at) return null
  const { rows } = await query(
    `SELECT ${TOKEN_COLUMNS} FROM refresh_tokens n
     WHERE n.user_id = $1 AND n.id <> $2
       AND n.created_at = (SELECT revoked_at FROM refresh_tokens WHERE id = $2)
     FOR UPDATE`,
    [row.user_id, row.id],
  )
  return rows.length === 1 ? rows[0] : null
}

/**
 * Rotate the refresh cookie and mint a new access token.
 *
 * Phones often lose a refresh response: the app is suspended or killed mid-request, or
 * the web view never writes the new cookie to disk. The app then sends the old token
 * again. When that token's successor has never been used, nobody else can be holding a
 * live copy, so the successor is withdrawn and the old token rotates again instead of
 * being treated as theft. A withdrawn token that shows up later means two copies exist,
 * and that is treated as theft.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{ isRetry?: boolean }} [options] - `isRetry`: the client already got `retry`
 *   for this cookie and is still holding it, so it never received the new one.
 * @returns {Promise<{ userId: string, accessToken: string } | { retry: true } | null>}
 *   `retry` when another tab rotated this token moments ago (the browser already holds
 *   the new cookie). Null when there is no valid session; the cookie is cleared, and a
 *   reused token that cannot be explained revokes all of that user's sessions.
 */
export async function rotateSession(req, res, { isRetry = false } = {}) {
  const token = readRefreshCookie(req)
  if (!token) return null

  /** @type {{ rotated: string, userId: string } | { retry: true } | { theft: string } | null} */
  const outcome = await withTransaction(async () => {
    const { rows } = await query(
      `SELECT ${TOKEN_COLUMNS} FROM refresh_tokens WHERE token = $1 FOR UPDATE`,
      [hashToken(token)],
    )
    const row = rows[0]
    if (!row) return null
    if (row.withdrawn) return { theft: row.user_id }
    if (!row.is_revoked) {
      return new Date(row.expires_at) < new Date() ? null : rotateRow(row)
    }

    const revokedAgo = row.revoked_at ? Date.now() - new Date(row.revoked_at).getTime() : Infinity
    const successor = await findSuccessor(row)

    if (successor && !successor.is_revoked) {
      // Rotated, and the new token has not been used yet.
      if (revokedAgo < ROTATION_GRACE_MS && !isRetry) return { retry: true }
      if (new Date(row.expires_at) < new Date()) return null
      await query(
        `UPDATE refresh_tokens SET is_revoked = true, revoked_at = now(), expires_at = now()
         WHERE id = $1`,
        [successor.id],
      )
      return rotateRow(row)
    }

    if (!successor) {
      // Signed out, or rotated before rotations were linked: the old multi-tab check.
      const { rows: live } = await query(
        `SELECT 1 FROM refresh_tokens
         WHERE user_id = $1 AND is_revoked = false
           AND created_at >= (SELECT revoked_at FROM refresh_tokens WHERE id = $2)
         LIMIT 1`,
        [row.user_id, row.id],
      )
      if (live.length && revokedAgo < ROTATION_GRACE_MS) return { retry: true }
    } else if (revokedAgo < ROTATION_GRACE_MS) {
      return { retry: true }
    }
    // The successor was used, or nothing explains the reuse: someone else holds a copy.
    return { theft: row.user_id }
  })

  if (outcome && 'theft' in outcome) {
    await revokeAllSessions(outcome.theft)
    res.clearCookie(REFRESH_COOKIE, cookieOptions())
    return null
  }
  if (!outcome) {
    res.clearCookie(REFRESH_COOKIE, cookieOptions())
    return null
  }
  if ('retry' in outcome) return outcome
  // Only once committed, so a rolled-back rotation never hands out its token.
  setRefreshCookie(res, outcome.rotated)
  return { userId: outcome.userId, accessToken: signAccessToken(outcome.userId) }
}

/**
 * End the current browser session (logout).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
export async function endSession(req, res) {
  const token = readRefreshCookie(req)
  if (token) {
    await query(
      `UPDATE refresh_tokens SET is_revoked = true, revoked_at = COALESCE(revoked_at, now())
       WHERE token = $1`,
      [hashToken(token)],
    )
  }
  res.clearCookie(REFRESH_COOKIE, cookieOptions())
}

/**
 * Revoke every refresh token for a user (sign out everywhere, password change).
 * Access tokens already issued stay valid until they expire (15 minutes at most).
 * @param {string} userId
 * @returns {Promise<number>} Sessions revoked.
 */
export async function revokeAllSessions(userId) {
  const result = await query(
    `UPDATE refresh_tokens SET is_revoked = true, revoked_at = now()
     WHERE user_id = $1 AND is_revoked = false`,
    [userId],
  )
  return result.rowCount || 0
}

/**
 * Delete refresh tokens past their expiry. Every refresh rotates the token, so an active
 * user adds a row each 15 minutes; revoked rows are kept until they expire because a
 * rotated token showing up again is how a stolen copy is detected.
 * @returns {Promise<number>} Rows deleted.
 */
export async function deleteExpiredSessions() {
  const { rowCount } = await query(
    `DELETE FROM refresh_tokens WHERE expires_at < now() - interval '1 day'`,
  )
  return rowCount || 0
}

/**
 * Run `deleteExpiredSessions` daily (SESSION_CLEANUP_CRON, default 03:20 UTC) on one
 * instance.
 * @returns {import('node-cron').ScheduledTask | null}
 */
export function startSessionCleanupScheduler() {
  const schedule = process.env.SESSION_CLEANUP_CRON || '20 3 * * *'
  if (!cron.validate(schedule)) {
    console.error(`Invalid SESSION_CLEANUP_CRON "${schedule}"; session cleanup not scheduled`)
    return null
  }
  return cron.schedule(
    schedule,
    () => {
      withJobLock('session-cleanup', deleteExpiredSessions, { minIntervalMs: 60 * 60_000 })
        .then((deleted) => {
          if (typeof deleted === 'number' && deleted) {
            console.log(`Session cleanup: deleted ${deleted} expired refresh token(s)`)
          }
        })
        .catch((error) => console.error('Session cleanup failed:', error.message))
    },
    { timezone: 'UTC' },
  )
}

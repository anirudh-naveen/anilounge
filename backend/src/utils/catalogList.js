/**
 * catalogList.js — page sizes and row shape for GET /api/content.
 *
 * The Search page downloads the whole catalog (seasons as their own rows) to search it
 * locally. That list is over 12k rows, so its rows leave out what Search never reads,
 * which keeps the response small enough for phones to download and parse.
 */

/** Page size for ordinary catalog lists (rails, catalog pages). */
export const MAX_LIST_LIMIT = 100
/** Page size for the full search list (`seasons=1`); the client pages through the rest. */
export const MAX_SEARCH_LIST_LIMIT = 10000

/**
 * The page size to use for a request.
 * @param {unknown} raw - `req.query.limit`.
 * @param {{ searchList?: boolean }} [options]
 * @returns {number} A whole number from 1 to the cap (default 20).
 */
export const clampListLimit = (raw, { searchList = false } = {}) => {
  const parsed = Number.parseInt(String(raw ?? ''), 10)
  const max = searchList ? MAX_SEARCH_LIST_LIMIT : MAX_LIST_LIMIT
  if (!Number.isFinite(parsed) || parsed < 1) return 20
  return Math.min(parsed, max)
}

/** Fields the Search page never reads (detail pages fetch the full title). */
const SEARCH_ROW_OMIT = new Set([
  'relationships',
  'trailer',
  'tagline',
  'backdropPath',
  'bannerPath',
  'createdAt',
  'updatedAt',
  'lastUpdated',
])

/**
 * A catalog row trimmed for the search list: unused fields and empty values dropped,
 * studios reduced to id and name. `summary: true` tells the client to fetch the full
 * title before showing its details.
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
export const toSearchRow = (row) => {
  const out = {}
  for (const [key, value] of Object.entries(row)) {
    if (SEARCH_ROW_OMIT.has(key)) continue
    if (value === null || value === undefined || value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    if (key === 'studioEntities' && Array.isArray(value)) {
      out[key] = value.map((studio) => ({ _id: studio?._id, name: studio?.name }))
      continue
    }
    out[key] = value
  }
  out.summary = true
  return out
}

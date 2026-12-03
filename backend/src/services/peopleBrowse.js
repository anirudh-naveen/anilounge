/**
 * Search's Characters and Voice Actors tabs: one page of trending people by default,
 * else search, filter, and sort over everyone stored.
 *
 * Layer: domain service used by `entityController.browseEntities`. Reads only the
 * database. Trending characters and voice actors come from titles airing now or out
 * in the last year, anime and other animation taking turns (`trendingCte`).
 * "Popularity" is the AniList favourites count stored in a character's appearance
 * importance (utils/entities.js `characterImportanceScore`).
 */

import { query, withReplica } from '../../config/postgres.js'
import { escapeLike } from '../db/mongoFilter.js'
import { characterPortraitPath } from '../utils/entities.js'
import { ANILIST_ORIGIN_COUNTRIES } from './anilistService.js'

export const PEOPLE_PAGE_SIZE = 24
const RECENT_DAYS = 365
const PER_TITLE = 2
const MAX_PAGE = 500
const ROLES = ['main', 'supporting', 'cameo']
const MEDIA_KINDS = { movie: ['movie', 'special'], series: ['series', 'season'] }
const CHARACTER_SORTS = ['popularity', 'titles', 'favorites', 'name']
const VOICE_SORTS = ['popularity', 'roles', 'favorites', 'name']
const LANGUAGES_TTL_MS = 60 * 60 * 1000

let languagesCache = { at: 0, value: [] }

const RECENT = (column) => `${column} BETWEEN current_date - ${RECENT_DAYS} AND current_date`
/** SQL twin of utils/entities.js `isCharacterPortrait`: not an actor photo or placeholder. */
const PORTRAIT = `c.image_path ~* '^https?://'
  AND c.image_path !~* '(image\\.tmdb\\.org|questionmark|voiceactor|anilist.*/default\\.(jpe?g|png)$)'`
const ANIME_COUNTRIES = [...ANILIST_ORIGIN_COUNTRIES].map((code) => `'${code}'`).join(', ')
/** Anime: listed on MAL or AniList, or made where AniList lists animation from. */
const ANIME = (alias, country) =>
  `(${alias}.mal_id IS NOT NULL OR ${alias}.anilist_id IS NOT NULL
    OR ${country} IN (${ANIME_COUNTRIES}))`
/** TMDB cast entries that aren't one character (narrators, crowds, extra voices). */
const NOT_A_CHARACTER = `c.name !~* '(narrator|additional voices|crowd|uncredited|himself|herself)'`

/**
 * Trending people, as SQL CTEs ending in `trending` (character_id, root, work_id,
 * anime, recent, n, pool_rank). Titles airing now or released in the last RECENT_DAYS
 * count first, any title once those run out. Anime and other animation are ranked
 * apart and interleaved one for one, so neither crowds out the other:
 * - anime: main characters with an AniList entry, by AniList favourites (stored in
 *   the appearance importance, utils/entities.js `characterImportanceScore`);
 * - other: the leading cast of the most popular titles on TMDB, by cast order.
 * A series (through its seasons) or a standalone title gives at most PER_TITLE, so one
 * long-running franchise can't fill the page.
 * @param {{ portraits: boolean }} options - Only characters with their own portrait
 *   (the Characters tab; TMDB has no character art, so most non-anime casts drop out).
 * @returns {string}
 */
function trendingCte({ portraits }) {
  return `
  roots AS (
    SELECT sn.content_id AS work_id, sn.series_id AS root,
           ${ANIME('w', 'COALESCE(sn.origin_country, s.origin_country)')} AS anime,
           sn.airing_status = 'airing' OR ${RECENT('sn.release_date')} AS recent, s.popularity AS pop
    FROM seasons sn JOIN content w ON w.id = sn.content_id
    LEFT JOIN series s ON s.content_id = sn.series_id
    UNION ALL
    SELECT s.content_id, s.content_id,
           s.origin_country IN (${ANIME_COUNTRIES})
             OR EXISTS (SELECT 1 FROM seasons x JOIN content xw ON xw.id = x.content_id
                        WHERE x.series_id = s.content_id AND ${ANIME('xw', 'x.origin_country')}),
           s.airing_status = 'airing' OR EXISTS (SELECT 1 FROM seasons x
             WHERE x.series_id = s.content_id AND ${RECENT('x.release_date')}),
           s.popularity
    FROM series s
    UNION ALL
    SELECT m.content_id, m.content_id, ${ANIME('w', 'm.origin_country')},
           ${RECENT('m.release_date')}, m.popularity
    FROM movies m JOIN content w ON w.id = m.content_id
    UNION ALL
    SELECT sp.content_id, sp.content_id, ${ANIME('w', 'sp.origin_country')},
           ${RECENT('sp.release_date')}, sp.popularity
    FROM specials sp JOIN content w ON w.id = sp.content_id
  ),
  best AS (
    SELECT DISTINCT ON (a.character_id) a.character_id, r.root, a.work_id, r.anime,
           COALESCE(r.recent, false) AS recent, COALESCE(r.pop, 0) AS pop,
           a.importance % 1000000 AS favs
    FROM roots r
    JOIN appearances a ON a.work_id = r.work_id
    JOIN content c ON c.id = a.character_id
    WHERE (r.anime AND a.role = 'main' AND c.anilist_id IS NOT NULL
           OR NOT r.anime AND a.role IN ('main', 'supporting') AND ${NOT_A_CHARACTER})
      ${portraits ? `AND ${PORTRAIT}` : ''}
    ORDER BY a.character_id, COALESCE(r.recent, false) DESC, a.importance DESC
  ),
  capped AS (
    SELECT * FROM (
      SELECT best.*, row_number() OVER (
        PARTITION BY root ORDER BY recent DESC, favs DESC, character_id) AS n
      FROM best
    ) ranked
    WHERE n <= ${PER_TITLE}
  ),
  trending AS (
    SELECT capped.*, row_number() OVER (
      PARTITION BY anime
      ORDER BY recent DESC, CASE WHEN anime THEN favs ELSE pop END DESC, n, character_id
    ) AS pool_rank
    FROM capped
  )`
}

/**
 * @param {Record<string, unknown>} raw - Request query.
 * @param {'character' | 'voice_actor'} type
 * @returns {{ q: string, role: string | null, media: string | null, language: string | null,
 *   sort: string, direction: 'asc' | 'desc', page: number }}
 */
export function parseBrowseQuery(raw, type) {
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
  const sorts = type === 'voice_actor' ? VOICE_SORTS : CHARACTER_SORTS
  const sort = sorts.includes(raw.sort) ? raw.sort : 'popularity'
  const defaultDirection = sort === 'name' ? 'asc' : 'desc'
  const page = Math.min(MAX_PAGE, Math.max(1, parseInt(String(raw.page), 10) || 1))
  return {
    q: text(raw.q, 100),
    role: type === 'character' && ROLES.includes(raw.role) ? raw.role : null,
    media: type === 'character' && MEDIA_KINDS[raw.media] ? raw.media : null,
    language: type === 'voice_actor' ? text(raw.language, 40) || null : null,
    sort,
    direction:
      raw.direction === 'asc' || raw.direction === 'desc' ? raw.direction : defaultDirection,
    page,
  }
}

/**
 * Whether a parsed query asks for nothing but the default view (the trending page).
 * @param {ReturnType<typeof parseBrowseQuery>} parsed
 * @returns {boolean}
 */
export function isTrendingQuery(parsed) {
  return (
    !parsed.q &&
    !parsed.role &&
    !parsed.media &&
    !parsed.language &&
    parsed.sort === 'popularity' &&
    parsed.direction === 'desc'
  )
}

/**
 * @param {'character' | 'voice_actor'} type
 * @param {Record<string, unknown>} raw - Request query (`q`, `role`, `media`,
 *   `language`, `sort`, `direction`, `page`).
 * @returns {Promise<{ items: object[], page: number, pageSize: number, total: number,
 *   trending: boolean, languages?: string[] }>}
 */
export async function browsePeople(type, raw = {}) {
  const parsed = parseBrowseQuery(raw, type)
  const trending = isTrendingQuery(parsed)
  const result =
    type === 'voice_actor'
      ? trending
        ? await trendingVoices()
        : await searchVoices(parsed)
      : trending
        ? await trendingCharacters()
        : await searchCharacters(parsed)
  return {
    ...result,
    page: trending ? 1 : parsed.page,
    pageSize: PEOPLE_PAGE_SIZE,
    trending,
    ...(type === 'voice_actor' ? { languages: await voiceLanguages() } : {}),
  }
}

/**
 * @param {object} row
 * @returns {object} Card for a character.
 */
function characterCard(row) {
  return {
    _id: row.id,
    entityType: 'character',
    name: row.name,
    imagePath: characterPortraitPath(row.image_path),
    subtitle: row.work_name || '',
    titleCount: Number(row.works) || 0,
  }
}

/**
 * @param {object} row
 * @returns {object} Card for a voice actor.
 */
function voiceCard(row) {
  return {
    _id: row.id,
    entityType: 'voice_actor',
    name: row.name,
    imagePath: row.image_path || '',
    subtitle: row.character_name || '',
    languages: (row.languages || []).filter(Boolean),
    roleCount: Number(row.roles) || 0,
  }
}

async function trendingCharacters() {
  const { rows } = await withReplica(() =>
    query(
      `WITH ${trendingCte({ portraits: true })}
       SELECT c.id::text AS id, split_part(c.name, ' / ', 1) AS name, c.image_path,
              w.name AS work_name,
              (SELECT count(DISTINCT x.work_id) FROM appearances x
               WHERE x.character_id = t.character_id)::int AS works
       FROM trending t
       JOIN content c ON c.id = t.character_id
       JOIN content w ON w.id = t.work_id
       ORDER BY t.pool_rank, t.anime DESC
       LIMIT ${PEOPLE_PAGE_SIZE}`,
    ),
  )
  return { items: rows.map(characterCard), total: rows.length }
}

/**
 * Who voices the trending characters (portrait or not): one voice with a photo per
 * character (for anime the Japanese one when credited, from the trending title first),
 * each voice once, ordered like its best-known trending character. A TMDB credit
 * naming several characters ("Homer Simpson / Abe Simpson") shows the first.
 */
async function trendingVoices() {
  const { rows } = await withReplica(() =>
    query(
      `WITH ${trendingCte({ portraits: false })},
       credited AS (
         SELECT DISTINCT ON (t.character_id) t.character_id, t.anime, t.pool_rank, vc.voice_id
         FROM trending t
         JOIN appearances a ON a.character_id = t.character_id
         JOIN voice_credits vc ON vc.appearance_id = a.id
         JOIN content v ON v.id = vc.voice_id
         WHERE v.image_path IS NOT NULL
         ORDER BY t.character_id, t.anime AND vc.language = 'Japanese' DESC,
                  a.work_id = t.work_id DESC, vc.voice_id
       ),
       picked AS (
         SELECT DISTINCT ON (voice_id) * FROM credited
         ORDER BY voice_id, pool_rank
       )
       SELECT p.id::text AS id, p.name, p.image_path,
              split_part(ch.name, ' / ', 1) AS character_name,
              (SELECT array_agg(DISTINCT x.language) FROM voice_credits x
               WHERE x.voice_id = k.voice_id) AS languages,
              (SELECT count(DISTINCT xa.character_id) FROM voice_credits x
               JOIN appearances xa ON xa.id = x.appearance_id
               WHERE x.voice_id = k.voice_id)::int AS roles
       FROM picked k
       JOIN content p ON p.id = k.voice_id
       JOIN content ch ON ch.id = k.character_id
       ORDER BY k.pool_rank, k.anime DESC
       LIMIT ${PEOPLE_PAGE_SIZE}`,
    ),
  )
  return { items: rows.map(voiceCard), total: rows.length }
}

/**
 * WHERE clause matching a name, its English and native forms, and aliases.
 * @param {string} alias - Table alias of the content row.
 * @param {string} extraName - Column with the English name.
 * @param {string} param - Placeholder holding the LIKE pattern.
 * @returns {string}
 */
function nameMatch(alias, extraName, param) {
  return `(${alias}.name ILIKE ${param} OR ${alias}.native_name ILIKE ${param}
    OR ${extraName} ILIKE ${param}
    OR EXISTS (SELECT 1 FROM content_akas k WHERE k.content_id = ${alias}.id AND k.name ILIKE ${param}))`
}

const FAVORITES = (alias) =>
  `(SELECT count(*) FROM favorites f WHERE f.content_id = ${alias}.id)::int`

async function searchCharacters({ q, role, media, sort, direction, page }) {
  const params = []
  const where = []
  if (q) where.push(nameMatch('c', 'ch.english_name', `$${params.push(`%${escapeLike(q)}%`)}`))
  if (role) {
    where.push(`EXISTS (SELECT 1 FROM appearances x WHERE x.character_id = c.id
      AND x.role = $${params.push(role)})`)
  }
  if (media) {
    where.push(`EXISTS (SELECT 1 FROM appearances x JOIN content xw ON xw.id = x.work_id
      WHERE x.character_id = c.id AND xw.kind = ANY($${params.push(MEDIA_KINDS[media])}::text[]))`)
  }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const dir = direction === 'asc' ? 'ASC' : 'DESC'
  const order = {
    popularity: `max(a.importance % 1000000) ${dir} NULLS LAST`,
    titles: `count(DISTINCT a.work_id) ${dir}`,
    favorites: `${FAVORITES('c')} ${dir}`,
    name: `c.name ${dir}`,
  }[sort]
  const [{ rows }, count] = await withReplica(() =>
    Promise.all([
      query(
        `SELECT c.id::text AS id, c.name, c.image_path,
                (array_agg(w.name ORDER BY w.catalog_score DESC NULLS LAST))[1] AS work_name,
                count(DISTINCT a.work_id)::int AS works
         FROM content c
         JOIN characters ch ON ch.content_id = c.id
         LEFT JOIN appearances a ON a.character_id = c.id
         LEFT JOIN content w ON w.id = a.work_id
         ${filter}
         GROUP BY c.id, c.name, c.image_path
         ORDER BY ${order}, c.name, c.id
         LIMIT ${PEOPLE_PAGE_SIZE} OFFSET ${(page - 1) * PEOPLE_PAGE_SIZE}`,
        params,
      ),
      query(
        `SELECT count(*)::int AS n FROM content c JOIN characters ch ON ch.content_id = c.id ${filter}`,
        params,
      ),
    ]),
  )
  return { items: rows.map(characterCard), total: count.rows[0].n }
}

async function searchVoices({ q, language, sort, direction, page }) {
  const params = []
  const where = []
  if (q) where.push(nameMatch('p', 'v.english_name', `$${params.push(`%${escapeLike(q)}%`)}`))
  if (language) {
    where.push(`EXISTS (SELECT 1 FROM voice_credits x WHERE x.voice_id = p.id
      AND x.language ILIKE $${params.push(escapeLike(language))})`)
  }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const dir = direction === 'asc' ? 'ASC' : 'DESC'
  const order = {
    popularity: `count(DISTINCT a.character_id) FILTER (WHERE a.role = 'main') ${dir}`,
    roles: `count(DISTINCT a.character_id) ${dir}`,
    favorites: `${FAVORITES('p')} ${dir}`,
    name: `p.name ${dir}`,
  }[sort]
  const [{ rows }, count] = await withReplica(() =>
    Promise.all([
      query(
        `SELECT p.id::text AS id, p.name, p.image_path,
                (array_agg(ch.name ORDER BY a.importance DESC NULLS LAST))[1] AS character_name,
                array_agg(DISTINCT vc.language) AS languages,
                count(DISTINCT a.character_id)::int AS roles
         FROM content p
         JOIN voices v ON v.content_id = p.id
         LEFT JOIN voice_credits vc ON vc.voice_id = p.id
         LEFT JOIN appearances a ON a.id = vc.appearance_id
         LEFT JOIN content ch ON ch.id = a.character_id
         ${filter}
         GROUP BY p.id, p.name, p.image_path
         ORDER BY ${order}, p.name, p.id
         LIMIT ${PEOPLE_PAGE_SIZE} OFFSET ${(page - 1) * PEOPLE_PAGE_SIZE}`,
        params,
      ),
      query(
        `SELECT count(*)::int AS n FROM content p JOIN voices v ON v.content_id = p.id ${filter}`,
        params,
      ),
    ]),
  )
  return { items: rows.map(voiceCard), total: count.rows[0].n }
}

/**
 * Dub languages with voice credits, most credited first (for the language filter).
 * @returns {Promise<string[]>}
 */
async function voiceLanguages() {
  if (Date.now() - languagesCache.at < LANGUAGES_TTL_MS) return languagesCache.value
  const { rows } = await withReplica(() =>
    query(
      `SELECT language FROM voice_credits WHERE language IS NOT NULL AND language <> 'Unknown'
       GROUP BY language ORDER BY count(*) DESC LIMIT 20`,
    ),
  )
  languagesCache = { at: Date.now(), value: rows.map((row) => row.language) }
  return languagesCache.value
}

/**
 * Public user profiles, profile customization, and title favorites.
 *
 * Layer: controller. Serves the shareable `/users/:username` profile (favorites,
 * watchlist, and stats tabs, filtered by the owner's visibility settings),
 * saves profile settings, and toggles favorites on movies, series, and specials.
 */

import { query } from '../../config/postgres.js'
import { WATCHABLE_KINDS } from '../db/kinds.js'
import { attachContentRelations, mapContentRow } from '../models/Content.js'
import Entity from '../models/Entity.js'
import User from '../models/User.js'
import { serializeEntity } from '../utils/entities.js'
import { computeProfileStats } from '../utils/profileStats.js'
import { loadWatchHistory } from '../services/watchEvents.js'
import { attachSeriesSeasonCounts } from '../services/seriesStructure.js'
import { getAvatar } from '../services/avatarService.js'
import { moderationMessage } from '../utils/moderation.js'
import { listProfileFriends, relationshipBetween } from '../services/friendService.js'
import { hasBlocked } from '../services/blockService.js'
import { canMessageUser } from '../services/messageService.js'
import { BOT_EMAILS, LOUNGE_KEEPER, botForEmail } from '../utils/botAccount.js'
import { listProfileConnections } from '../services/connectionService.js'
import { listBadgeHolders } from '../services/badgeService.js'
import { sendError } from '../utils/httpError.js'
import { addFavorite, FAVORITE_ORDER_SQL, reorderFavorites } from '../services/favoriteService.js'
import {
  normalizePreferences,
  normalizeProfileSettings,
  PROFILE_BIO_MAX,
} from '../utils/profileSettings.js'

const PUBLIC_CONTENT_FIELDS = [
  '_id',
  'title',
  'englishTitle',
  'nativeTitle',
  'contentType',
  'posterPath',
  'releaseDate',
  'runtime',
  'episodeCount',
  'malEpisodes',
  'unifiedScore',
  'genres',
  'malStatus',
  'nextEpisodeAirDate',
  // Lets the watchlist list a one-season show (its season row) as a series.
  'seriesSeasonCount',
]

/**
 * Card-sized projection of a catalog title.
 * @param {object} content
 * @returns {object}
 */
function slimContent(content) {
  const out = {}
  for (const field of PUBLIC_CONTENT_FIELDS) out[field] = content[field]
  return out
}

/**
 * Card-sized projection of a favorited character, voice actor, or studio.
 * @param {object} entity
 * @returns {object}
 */
function slimEntity(entity) {
  const { appearances, about, alternativeNames, ...rest } = serializeEntity(entity, {
    isFavorited: true,
  })
  return rest
}

/**
 * Favorited titles for a user, newest first, with genres attached.
 * @param {string} userId
 * @returns {Promise<object[]>}
 */
async function loadFavoriteContent(userId) {
  const { rows } = await query(
    `SELECT w.*, f.added_at AS favorited_at
     FROM favorites f
     JOIN works w ON w.id = f.content_id
     WHERE f.user_id = $1
     ORDER BY ${FAVORITE_ORDER_SQL}`,
    [userId],
  )
  const docs = await attachContentRelations(rows.map(mapContentRow))
  return docs.map(slimContent)
}

/**
 * Lounge Keeper's watchlist: the community's, not its own. Every title at least one
 * member has completed, shown as completed, rated with the average of members' own
 * AniLounge scores (to the tenth; null when nobody rated it). Bots, demo, and banned
 * accounts (and unverified sign-ups) don't count. Latest completion first.
 * @returns {Promise<object[]>} Public watchlist rows (`content`, `status`, `rating`, ...).
 */
async function loadCommunityWatchlist() {
  const members = `SELECT id FROM users
     WHERE NOT is_demo AND banned_at IS NULL AND email_verified_at IS NOT NULL
       AND email <> ALL($1::text[])`
  const { rows } = await query(
    `WITH done AS (
       SELECT w.content_id, min(w.added_at) AS added_at, max(w.updated_at) AS updated_at
       FROM watchlist w
       WHERE w.status = 'completed' AND w.user_id IN (${members})
       GROUP BY w.content_id
     ),
     scores AS (
       SELECT r.content_id, round(avg(r.score)::numeric, 1) AS average
       FROM ratings r
       WHERE r.content_id IN (SELECT content_id FROM done) AND r.user_id IN (${members})
       GROUP BY r.content_id
     )
     SELECT wk.*, done.added_at AS community_added_at, done.updated_at AS community_updated_at,
            scores.average AS community_rating
     FROM done
     JOIN works wk ON wk.id = done.content_id
     LEFT JOIN scores ON scores.content_id = done.content_id
     ORDER BY done.updated_at DESC`,
    [BOT_EMAILS],
  )
  const docs = await attachContentRelations(rows.map(mapContentRow))
  return docs.map((content, index) => {
    const row = rows[index]
    return {
      content: slimContent(content),
      status: 'completed',
      rating: row.community_rating === null ? null : Number(row.community_rating),
      currentEpisode: content.episodeCount || content.malEpisodes || 0,
      addedAt: row.community_added_at,
      updatedAt: row.community_updated_at,
    }
  })
}

/**
 * Favorited entities for a user in the owner's ranking, grouped by type.
 * @param {object} user - Loaded `User` with `favoriteEntities`.
 * @returns {Promise<{ characters: object[], voiceActors: object[], studios: object[] }>}
 */
async function loadFavoriteEntities(user) {
  const rows = (user.favoriteEntities || []).filter((row) =>
    ['character', 'voice', 'studio'].includes(row.kind),
  )
  const groups = { characters: [], voiceActors: [], studios: [] }
  if (!rows.length) return groups
  const entities = await Entity.find({ _id: { $in: rows.map((row) => row.entity) } })
  const byId = new Map(entities.map((entity) => [String(entity._id), entity]))
  // Same order as FAVORITE_ORDER_SQL: ranked first, then unranked newest first.
  const ordered = [...rows].sort(
    (a, b) =>
      (a.position ?? Infinity) - (b.position ?? Infinity) ||
      new Date(b.addedAt) - new Date(a.addedAt),
  )
  for (const row of ordered) {
    const entity = byId.get(String(row.entity))
    if (!entity) continue
    const slim = slimEntity(entity)
    if (slim.entityType === 'character') groups.characters.push(slim)
    else if (slim.entityType === 'voice_actor') groups.voiceActors.push(slim)
    else if (slim.entityType === 'studio') groups.studios.push(slim)
  }
  return groups
}

/**
 * Public profile for `params.username`.
 * Private profiles and hidden tabs are only returned to the owner; email and
 * watchlist notes are never included. Signed-in visitors also get their
 * `relationship` to the owner (`friends`, `outgoing`, `incoming`, or `none`) and whether
 * they `blocked` the owner. `friends` lists the owner's friends for the Friends tab. Bot
 * accounts show only their own fixed tabs (utils/botAccount.js). `connections` lists the owner's linked AniList, MyAnimeList,
 * and TMDB accounts unless `settings.showConnections` is off.
 *
 * @param {import('express').Request} req - Reads `params.username`; `req.user` when signed in.
 * @param {import('express').Response} res - 200 `{ data: profile }`, 404 unknown or private, or 500.
 * @returns {Promise<void>}
 */
export const getPublicProfile = async (req, res) => {
  try {
    const username = String(req.params.username || '').trim()
    const user = username
      ? await User.findOne({ username }).populate({ path: 'watchlist.content' })
      : null
    const isOwner = Boolean(user && req.user && String(req.user._id) === String(user._id))
    const settings = user ? normalizeProfileSettings(user.profileSettings) : null

    if (!user || user.bannedAt || (!settings.isPublic && !isOwner)) {
      return res.status(404).json({ success: false, message: 'Profile not found.' })
    }

    // Bots show a fixed set of tabs (utils/botAccount.js), whatever their settings say.
    const bot = botForEmail(user.email)
    const visibleTabs = bot
      ? settings.tabOrder.filter((tab) => bot.profileTabs.includes(tab))
      : settings.tabOrder.filter((tab) => isOwner || !settings.hiddenTabs.includes(tab))
    const shows = (tab) => visibleTabs.includes(tab)
    const watchlistRows = (user.watchlist || []).filter(
      (item) => item.content && typeof item.content === 'object',
    )
    if (shows('watchlist')) await attachSeriesSeasonCounts(watchlistRows.map((row) => row.content))

    const [favoriteContent, favoriteEntities] = shows('favorites')
      ? await Promise.all([loadFavoriteContent(user._id), loadFavoriteEntities(user)])
      : [[], null]

    const [relationship, blocked] =
      req.user && !isOwner
        ? await Promise.all([
            relationshipBetween(req.user._id, user._id),
            hasBlocked(req.user._id, user._id),
          ])
        : [null, false]
    const canMessage =
      req.user && !isOwner && !blocked
        ? await canMessageUser(req.user._id, user._id, relationship)
        : false
    const history = shows('stats') ? await loadWatchHistory(user._id) : null
    const connections = settings.showConnections ? await listProfileConnections(user._id) : []
    const friends = shows('friends') ? await listProfileFriends(user._id) : null

    res.json({
      success: true,
      data: {
        relationship,
        blocked,
        canMessage,
        /** A bot account (Lounge Keeper / Cleaner / Guide): it can't be blocked. */
        isBot: Boolean(bot),
        user: {
          id: user._id,
          username: user.username,
          profilePicture: user.profilePicture,
          bio: user.bio || '',
          createdAt: user.createdAt,
          // Only what the profile shows: other preferences (Search's view) stay private.
          preferences: { favoriteGenres: normalizePreferences(user.preferences).favoriteGenres },
        },
        settings,
        connections,
        isOwner,
        tabs: visibleTabs,
        favorites: shows('favorites') ? { content: favoriteContent, ...favoriteEntities } : null,
        watchlist: !shows('watchlist')
          ? null
          : bot === LOUNGE_KEEPER
            ? await loadCommunityWatchlist()
            : watchlistRows.map((item) => ({
                content: slimContent(item.content),
                status: item.status,
                rating: item.rating,
                currentEpisode: item.currentEpisode,
                addedAt: item.addedAt,
                updatedAt: item.updatedAt,
              })),
        stats: shows('stats') ? computeProfileStats(watchlistRows, new Date(), history) : null,
        friends,
      },
    })
  } catch (error) {
    console.error('Error fetching public profile:', error)
    res.status(500).json({ success: false, message: 'Error fetching profile' })
  }
}

/**
 * Save profile customization (visibility, accent, headline, tabs) and bio.
 *
 * @param {import('express').Request} req - Optional `body.settings` (partial) and `body.bio`.
 * @param {import('express').Response} res - 200 `{ data: { settings, bio } }`, 400 bio too long or blocked language, 404, or 500.
 * @returns {Promise<void>}
 */
export const updateProfileSettings = async (req, res) => {
  try {
    const { settings, bio } = req.body || {}
    if (bio !== undefined && (typeof bio !== 'string' || bio.length > PROFILE_BIO_MAX)) {
      return res.status(400).json({
        success: false,
        message: `Bio must be ${PROFILE_BIO_MAX} characters or fewer.`,
      })
    }

    const blocked = moderationMessage({
      Bio: bio,
      Headline: settings && typeof settings === 'object' ? settings.headline : undefined,
    })
    if (blocked) {
      return res.status(400).json({ success: false, message: blocked })
    }

    const user = req.user
    // The demo login is public, so its profile text would be anyone's words.
    const changesBio = bio !== undefined && bio.trim() !== (user.bio || '')
    const changesHeadline =
      typeof settings?.headline === 'string' &&
      settings.headline.trim() !== normalizeProfileSettings(user.profileSettings).headline
    if (user.isDemo() && (changesBio || changesHeadline)) {
      return res.status(403).json({
        success: false,
        code: 'DEMO_READ_ONLY',
        message: "The demo account's bio and headline can't be changed.",
      })
    }
    if (settings !== undefined) {
      user.profileSettings = normalizeProfileSettings(
        settings,
        normalizeProfileSettings(user.profileSettings),
      )
    }
    if (bio !== undefined) user.bio = bio.trim()
    await user.save()

    res.json({
      success: true,
      message: 'Profile updated.',
      data: { settings: normalizeProfileSettings(user.profileSettings), bio: user.bio || '' },
    })
  } catch (error) {
    console.error('Error updating profile settings:', error)
    res.status(500).json({ success: false, message: 'Error updating profile' })
  }
}

/**
 * IDs of the signed-in user's favorited titles, plus every season of a favorited series
 * (drives card heart state).
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res - 200 `{ data: string[] }` or 500.
 * @returns {Promise<void>}
 */
export const getFavoriteContentIds = async (req, res) => {
  try {
    // A season stands for its series, so a favorited series' seasons read as favorites too.
    const { rows } = await query(
      `SELECT f.content_id
       FROM favorites f
       JOIN content c ON c.id = f.content_id
       WHERE f.user_id = $1 AND c.kind = ANY($2::text[])
       UNION
       SELECT sn.content_id
       FROM favorites f
       JOIN seasons sn ON sn.series_id = f.content_id
       WHERE f.user_id = $1`,
      [req.user._id, WATCHABLE_KINDS],
    )
    res.json({ success: true, data: rows.map((row) => String(row.content_id)) })
  } catch (error) {
    console.error('Error fetching favorite titles:', error)
    res.status(500).json({ success: false, message: 'Error fetching favorites' })
  }
}

/**
 * Add (`POST`) or remove (`DELETE`) a movie, series, or special from favorites. A season
 * stands for its whole series: favoriting one favorites the series.
 *
 * @param {import('express').Request} req - `params.id` title id; method selects the action.
 * @param {import('express').Response} res - 200 `{ data: { contentId, isFavorited } }` (the
 *   series' id for a season), 404 not a title, or 500.
 * @returns {Promise<void>}
 */
export const toggleContentFavorite = async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT c.kind, sn.series_id, sc.kind AS series_kind
       FROM content c
       LEFT JOIN seasons sn ON sn.content_id = c.id
       LEFT JOIN content sc ON sc.id = sn.series_id
       WHERE c.id = $1`,
      [req.params.id],
    )
    if (!rows[0] || !WATCHABLE_KINDS.includes(rows[0].kind)) {
      return res.status(404).json({ success: false, message: 'Content not found' })
    }
    const season = rows[0].series_id ? String(rows[0].series_id) : null
    const contentId = season || req.params.id
    const kind = season ? rows[0].series_kind : rows[0].kind

    const isFavorited = req.method !== 'DELETE'
    if (isFavorited) {
      await addFavorite(req.user._id, contentId, kind)
    } else {
      // Also clears a favorite saved on the season itself before seasons stood for their series.
      await query('DELETE FROM favorites WHERE user_id = $1 AND content_id = ANY($2::uuid[])', [
        req.user._id,
        [...new Set([contentId, req.params.id])],
      ])
    }

    res.json({ success: true, data: { contentId, isFavorited } })
  } catch (error) {
    sendError(res, error, 'Error updating favorite')
  }
}

/**
 * Rank one category of the signed-in user's favorites (movies, series, characters,
 * voice actors, or studios).
 *
 * @param {import('express').Request} req - `body.ids`: that category's favorites in the new order.
 * @param {import('express').Response} res - 200 `{ data: ids }`, 400 not one whole category, or 500.
 * @returns {Promise<void>}
 */
export const reorderFavoriteList = async (req, res) => {
  try {
    const ids = await reorderFavorites(req.user._id, req.body?.ids)
    res.json({ success: true, data: ids })
  } catch (error) {
    sendError(res, error, 'Error reordering favorites')
  }
}

/**
 * Serve a user's profile picture from the database. URLs carry a `?v=` version,
 * so responses are cached for a year and a new upload gets a new URL.
 *
 * @param {import('express').Request} req - `params.id` is the user id.
 * @param {import('express').Response} res - 200 image bytes, 404, or 500.
 * @returns {Promise<void>}
 */
export const getAvatarImage = async (req, res) => {
  try {
    const avatar = await getAvatar(req.params.id)
    if (!avatar) {
      return res.status(404).json({ success: false, message: 'No profile picture.' })
    }
    res.set({
      'Content-Type': avatar.contentType,
      'Content-Length': String(avatar.data.length),
      'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
      // Lets Vercel's edge (which proxies /api) keep the image, so repeat views never
      // reach the server or the database.
      'CDN-Cache-Control': 'public, max-age=31536000, immutable',
      'Last-Modified': new Date(avatar.updatedAt).toUTCString(),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
    })
    res.send(avatar.data)
  } catch (error) {
    console.error('Error serving avatar:', error)
    res.status(500).json({ success: false, message: 'Error loading picture' })
  }
}

/**
 * Public: badge holders and accent pickers, with each one's avatar frame and accent,
 * for avatars site-wide and the profile Badges section.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res - 200 `{ data: [{ id, username, badges, frame, accent }] }` or 500.
 * @returns {Promise<void>}
 */
export const listBadges = async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60')
    res.json({ success: true, data: await listBadgeHolders() })
  } catch (error) {
    sendError(res, error, 'Error loading badges')
  }
}

export default {
  listBadges,
  getAvatarImage,
  getPublicProfile,
  updateProfileSettings,
  getFavoriteContentIds,
  toggleContentFavorite,
  reorderFavoriteList,
}

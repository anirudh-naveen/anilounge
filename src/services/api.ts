/**
 * api.ts — Axios API client and content display helpers.
 *
 * Configures the backend base URL, keeps the access token in memory (renewed
 * from the httpOnly session cookie on 401), and exports auth, content, AI, and
 * watchlist endpoints used by Pinia stores and views. Both dev (Vite proxy) and
 * production (Vercel rewrite) call the API on the same origin under `/api`.
 */

import axios from 'axios'
import type { PostInput } from '@/types/forum'
import { POSTER_PLACEHOLDER } from '@/utils/posters'
import type {
  LoginCredentials,
  RegisterData,
  UpdateProfileData,
  WatchlistData,
  UpdateWatchlistData,
  WatchlistImportRequest,
  ConnectionProvider,
  ContentParams,
} from '@/types'
import type { ProfileSettings } from '@/types/profile'

/**
 * Base URL for API calls.
 * @param configured - `VITE_API_URL` at build time.
 * @param dev - Vite dev server.
 * @returns `/api`, or the configured backend when it isn't on Railway.
 */
export function resolveApiBaseUrl(
  configured = import.meta.env.VITE_API_URL as string | undefined,
  dev = import.meta.env.DEV,
): string {
  // Development: vite.config.ts proxies `/api` to the local backend, so the session
  // cookie is same-origin (a cross-origin localhost:5001 cookie is dropped by Safari).
  if (dev) return '/api'

  // Railway is reached through vercel.json's same-origin `/api` proxy. Calling it directly
  // makes the session cookie third-party; browsers drop it and every reload signs out.
  const usable = configured && !/\.railway\.app\b/i.test(configured) ? configured : undefined
  // Routes are mounted under `/api`; accept a bare origin like `https://api.example.com`.
  if (usable) return /\/api\/?$/.test(usable) ? usable : `${usable.replace(/\/+$/, '')}/api`
  // Same-origin `/api` is proxied to Railway by vercel.json, so the session cookie is
  // first-party and preview deployments do not hit CORS or a renamed Railway hostname.
  return '/api'
}

const API_BASE_URL = resolveApiBaseUrl()

export { API_BASE_URL }

/** Origin for `/uploads` and other backend files (empty in production when using `/api`). */
export const API_HOST = API_BASE_URL.replace(/\/api\/?$/, '')

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
    // Required by the cookie-based session endpoints (a cross-site form cannot send it).
    'X-Requested-With': 'XMLHttpRequest',
  },
  withCredentials: true, // Sends the httpOnly session cookie to /auth/refresh and /auth/revoke
})

// ---------------------------------------------------------------------------
// Session: the access token lives only in memory; an httpOnly cookie restores it.
// ---------------------------------------------------------------------------

/** Signed-in user fields returned by `/auth/refresh`. */
export interface SessionUser {
  id: string
  username: string
  email: string
  isDemoAccount?: boolean
  isAdmin?: boolean
  canEditContent?: boolean
  role?: 'user' | 'admin' | 'creator'
  profilePicture?: string | null
  createdAt?: string
  preferences?: { favoriteGenres: string[]; searchView?: 'seasons' | 'series' }
}

/** Result of a cookie refresh: a new access token and user, or null when signed out. */
export type RefreshedSession = { accessToken: string; user: SessionUser } | null

let accessToken: string | null = null
let refreshInFlight: Promise<RefreshedSession> | null = null
const sessionListeners = new Set<(session: RefreshedSession) => void>()

/** Set (or clear) the in-memory access token sent as `Authorization: Bearer`. */
export const setAccessToken = (token: string | null) => {
  accessToken = token
}

/** The current in-memory access token (for requests sent outside axios). */
export const getAccessToken = () => accessToken

/** Be told when a background refresh renews or ends the session. Returns an unsubscribe. */
export const onSessionChange = (listener: (session: RefreshedSession) => void) => {
  sessionListeners.add(listener)
  return () => sessionListeners.delete(listener)
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const requestRefresh = async (): Promise<RefreshedSession> => {
  // One retry covers another tab rotating the same cookie a moment earlier.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // A second try still holding the same cookie means the rotated one never arrived
      // (common when the app is suspended mid-request); the server then reissues it.
      const response = await api.post(
        '/auth/refresh',
        {},
        { skipAuthRefresh: true, headers: attempt ? { 'X-Refresh-Retry': '1' } : undefined },
      )
      return response.data.data as RefreshedSession
    } catch (err) {
      const code = (err as { response?: { data?: { code?: string } } }).response?.data?.code
      if (code !== 'REFRESH_RACE' || attempt === 1) return null
      await wait(300)
    }
  }
  return null
}

/**
 * Exchange the session cookie for a fresh access token. Concurrent callers share one
 * request, and tabs take turns (Web Locks) so they do not rotate the same cookie at once.
 * @returns The new token and user, or null when there is no valid session.
 */
export const refreshSession = (): Promise<RefreshedSession> => {
  if (!refreshInFlight) {
    const run = () => requestRefresh()
    const locked: Promise<RefreshedSession> =
      typeof navigator !== 'undefined' && navigator.locks
        ? // The DOM typings do not unwrap the callback's promise; the runtime does.
          (navigator.locks.request(
            'anilounge-session-refresh',
            run,
          ) as unknown as Promise<RefreshedSession>)
        : run()
    refreshInFlight = locked.finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

api.interceptors.request.use(
  (config) => {
    if (accessToken) {
      config.headers.Authorization = `Bearer ${accessToken}`
    }
    return config
  },
  (error) => {
    return Promise.reject(error)
  },
)

/** Sign-in steps whose 401 means "wrong password/code", not "session expired". */
const CREDENTIAL_PATHS = [
  '/auth/login',
  '/auth/2fa/verify',
  '/auth/verify-email',
  '/auth/unlock',
  '/auth/reset-password',
]

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config
    const isCredentialStep = CREDENTIAL_PATHS.includes(String(config?.url || ''))
    if (
      error.response?.status !== 401 ||
      isCredentialStep ||
      !config ||
      config.skipAuthRefresh ||
      config.retriedAfterRefresh
    ) {
      return Promise.reject(error)
    }

    // Access token expired: renew it from the session cookie and replay the request once.
    const hadSession = Boolean(accessToken)
    const session = await refreshSession()
    sessionListeners.forEach((listener) => listener(session))
    if (session) {
      setAccessToken(session.accessToken)
      config.retriedAfterRefresh = true
      config.headers.Authorization = `Bearer ${session.accessToken}`
      return api(config)
    }

    setAccessToken(null)
    if (hadSession) window.location.href = '/login'
    return Promise.reject(error)
  },
)

export const authAPI = {
  register: (userData: RegisterData) => api.post('/auth/register', userData),
  login: (credentials: LoginCredentials) => api.post('/auth/login', credentials),
  getProfile: () => api.get('/auth/profile'),
  logout: () => api.post('/auth/revoke', {}, { skipAuthRefresh: true }),
  signOutEverywhere: () => api.post('/account/sessions/revoke-all', {}),
  updateProfile: (data: UpdateProfileData) => api.put('/auth/profile', data),
  changePassword: (data: { currentPassword: string; newPassword: string }) =>
    api.put('/auth/change-password', data),
  deleteAccount: (password: string) => api.delete('/account', { data: { password } }),
  verifyEmail: (email: string, code: string) => api.post('/auth/verify-email', { email, code }),
  resendVerification: (email: string) => api.post('/auth/resend-verification', { email }),
  unlockAccount: (email: string, code: string) => api.post('/auth/unlock', { email, code }),
  forgotPassword: (email: string) => api.post('/auth/forgot-password', { email }),
  resetPassword: (email: string, code: string, password: string) =>
    api.post('/auth/reset-password', { email, code, password }),
  verifyTwoFactor: (challengeToken: string, code: string) =>
    api.post('/auth/2fa/verify', { challengeToken, code }),
  removeProfilePicture: () => api.delete('/account/profile-picture'),
  uploadProfilePicture: (formData: FormData) =>
    api.post('/auth/upload-profile-picture', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
}

export const entityAPI = {
  search: (params: { q: string; type?: string; limit?: number }) =>
    api.get('/entities', { params }),

  getById: (id: string) => api.get(`/entities/${id}`),

  /** Search's Characters / Voice Actors tabs: trending, or a filtered page. */
  browse: (params: {
    type: 'character' | 'voice_actor'
    q?: string
    role?: string
    media?: string
    language?: string
    sort?: string
    direction?: string
    page?: number
  }) => api.get('/entities/browse', { params }),

  getContentCharacters: (contentId: string) => api.get(`/content/${contentId}/characters`),

  favorite: (id: string) => api.post(`/entities/${id}/favorite`),

  unfavorite: (id: string) => api.delete(`/entities/${id}/favorite`),
}

export const securityAPI = {
  getStatus: () => api.get('/account/security'),

  startTwoFactorSetup: () => api.post('/account/2fa/setup', {}),

  enableTwoFactor: (code: string) => api.post('/account/2fa/enable', { code }),

  disableTwoFactor: (password: string, code: string) =>
    api.post('/account/2fa/disable', { password, code }),

  newBackupCodes: (code: string) => api.post('/account/2fa/backup-codes', { code }),
}

/** Optional email categories; account and security emails cannot be turned off. */
export interface EmailPreferences {
  announcements: boolean
  friend_requests: boolean
}

export const emailPreferencesAPI = {
  get: () => api.get('/account/email-preferences'),

  update: (changes: Partial<EmailPreferences>) => api.put('/account/email-preferences', changes),
}

/** Settings → Communication. */
export interface CommunicationSettings {
  /** Curses go through in private messages when both people turn this on; slurs never do. */
  allowProfanity: boolean
}

export const communicationAPI = {
  get: () => api.get('/account/communication'),

  update: (changes: CommunicationSettings) => api.put('/account/communication', changes),
}

/** Kinds of app push notification (Settings → Notifications); all on by default. */
export interface PushSettings {
  friends: boolean
  forum: boolean
  messages: boolean
  releases: boolean
}

export const pushAPI = {
  /** `platform` picks the push service: APNs for `ios`, Firebase for `android`. */
  registerDevice: (token: string, platform: 'ios' | 'android') =>
    api.post('/push/devices', { token, platform }),

  unregisterDevice: (token: string) => api.delete(`/push/devices/${encodeURIComponent(token)}`),

  getSettings: () => api.get('/push/settings'),

  updateSettings: (changes: Partial<PushSettings>) => api.put('/push/settings', changes),
}

/** Home screen widget sign-in (the app stores the token for its widgets). */
export const widgetAPI = {
  issueToken: () => api.post('/widget/token', {}),

  revokeToken: (token: string) => api.delete('/widget/token', { data: { token } }),
}

export const profileAPI = {
  getPublicProfile: (username: string) => api.get(`/users/${encodeURIComponent(username)}`),

  updateSettings: (data: { settings?: Partial<ProfileSettings>; bio?: string }) =>
    api.put('/profile/settings', data),

  /** Emblem next to your name: a badge id you hold, null (your highest), or 'none'. */
  getFavoriteContentIds: () => api.get('/favorites/content'),

  favoriteContent: (id: string) => api.post(`/content/${id}/favorite`),

  unfavoriteContent: (id: string) => api.delete(`/content/${id}/favorite`),

  /** Rank one category of your favorites: all of its ids, in the new order. */
  reorderFavorites: (ids: string[]) => api.put('/favorites/order', { ids }),
}

export const contentAPI = {
  getContent: (params: ContentParams) => api.get('/content', { params }),

  getContentById: (id: string) => api.get(`/content/${id}`),

  getContentEpisodes: (id: string) => api.get(`/content/${id}/episodes`),

  getRelatedContent: (contentId: string) => api.get(`/content/${contentId}/related`),

  /** Streaming links (AniList) and services in `region` (TMDB / JustWatch). */
  whereToWatch: (contentId: string, region: string) =>
    api.get(`/content/${contentId}/where-to-watch`, { params: { region } }),

  /** "Watchers who liked this also liked": community picks for a title. */
  similar: (contentId: string, limit = 12) =>
    api.get(`/content/${contentId}/similar`, { params: { limit } }),

  getFranchise: (id: string) => api.get(`/franchises/${id}`),
}

export const recommendationsAPI = {
  /** "Recommended for you" picks from the viewer's highest ratings. */
  list: (type: 'movie' | 'tv', limit = 20) =>
    api.get('/recommendations', { params: { type, limit } }),
}

export const aiAPI = {
  chat: (message: string, history: Array<{ role: string; text: string }> = []) =>
    api.post('/ai/chat', { message, history }),
}

export const homeAPI = {
  getActivity: () => api.get('/home/activity'),

  getUpdates: () => api.get('/home/updates'),

  getCharacterOfTheDay: () => api.get('/home/character-of-the-day'),
}

export const friendsAPI = {
  list: () => api.get('/friends'),

  search: (q: string) => api.get('/friends/search', { params: { q } }),

  sendRequest: (userId: string, message?: string) =>
    api.post('/friends/requests', { userId, message }),

  accept: (userId: string) => api.post(`/friends/requests/${userId}/accept`, {}),

  /** Decline an incoming request, cancel an outgoing one, or unfriend. */
  remove: (userId: string) => api.delete(`/friends/${userId}`),
}

/** Blocked users. Blocking also ends any friendship or request with them. */
export const blocksAPI = {
  list: () => api.get('/blocks'),

  block: (userId: string) => api.post(`/blocks/${userId}`, {}),

  unblock: (userId: string) => api.delete(`/blocks/${userId}`),
}

export const messagesAPI = {
  list: () => api.get('/messages'),

  unread: () => api.get('/messages/unread'),

  /** A page of one conversation; `before`/`after` are message ids. Marks it read. */
  thread: (userId: string, cursor: { before?: string; after?: string } = {}) =>
    api.get(`/messages/${userId}`, { params: cursor }),

  send: (userId: string, body: string) => api.post(`/messages/${userId}`, { body }),
}

export const inboxAPI = {
  /** A page of the inbox; `before` is the last item's `createdAt`. */
  list: (before?: string) => api.get('/inbox', { params: before ? { before } : {} }),

  unread: () => api.get('/inbox/unread'),

  /** Mark the given items read, or everything when `ids` is omitted. */
  markRead: (ids?: string[]) => api.post('/inbox/read', ids ? { ids } : {}),
}

export const forumAPI = {
  list: (params: {
    tag?: string
    season?: number
    episode?: number
    kind?: string
    sort?: string
    page?: number
    author?: string
    /** Search: every word must match a post's title, text, or tag names. */
    q?: string
  }) => api.get('/forum/posts', { params }),

  get: (postId: string) => api.get(`/forum/posts/${postId}`),

  create: (input: PostInput) => api.post('/forum/posts', input),

  update: (postId: string, input: PostInput) => api.patch(`/forum/posts/${postId}`, input),

  remove: (postId: string) => api.delete(`/forum/posts/${postId}`),

  like: (postId: string, liked: boolean) =>
    liked ? api.put(`/forum/posts/${postId}/like`) : api.delete(`/forum/posts/${postId}/like`),

  comment: (postId: string, body: string, parentId?: string | null) =>
    api.post(`/forum/posts/${postId}/comments`, { body, parentId: parentId || undefined }),

  updateComment: (commentId: string, body: string) =>
    api.patch(`/forum/comments/${commentId}`, { body }),

  removeComment: (commentId: string) => api.delete(`/forum/comments/${commentId}`),

  likeComment: (commentId: string, liked: boolean) =>
    liked
      ? api.put(`/forum/comments/${commentId}/like`)
      : api.delete(`/forum/comments/${commentId}/like`),

  /** Flag a post or comment for admins to review. */
  report: (kind: 'post' | 'comment', id: string, reason?: string) =>
    api.post(`/forum/${kind === 'post' ? 'posts' : 'comments'}/${id}/report`, { reason }),

  searchTags: (q: string) => api.get('/forum/tags', { params: { q } }),

  /** Characters in a title, main cast first (tag picker). */
  contentCharacters: (contentId: string) => api.get(`/forum/tags/${contentId}/characters`),

  /** Leading posts and highlighted comments for a title or character page. */
  highlights: (contentId: string) => api.get(`/forum/highlights/${contentId}`),

  /** A page of one user's comments, newest first, each with its post's title. */
  userComments: (author: string, page = 1) =>
    api.get('/forum/comments', { params: { author, page } }),

  /** Home's forum section; the pick refreshes every few hours. */
  home: () => api.get('/home/forum'),
}

export const adminAPI = {
  searchContent: (params: { q?: string; type?: string; page?: number }) =>
    api.get('/admin/content', { params }),

  getContent: (id: string) => api.get(`/admin/content/${id}`),

  updateContent: (id: string, body: { changes?: Record<string, unknown>; unlock?: string[] }) =>
    api.patch(`/admin/content/${id}`, body),

  /** Add or remove a cast/voice/studio link; returns the editor row `editorId`. */
  changeLink: (op: 'add' | 'remove', link: Record<string, unknown>, editorId: string) =>
    api.post(`/admin/links/${op}`, { link, editorId }),

  /** Set a franchise's watch order for everyone; an empty list resets it. */
  setFranchiseWatchOrder: (franchiseId: string, workIds: string[]) =>
    api.put(`/admin/franchises/${franchiseId}/watch-order`, { workIds }),

  /** Add a movie, series, or special to a franchise (moving it from another). */
  addFranchiseWork: (franchiseId: string, workId: string) =>
    api.post(`/admin/franchises/${franchiseId}/works`, { workId }),

  reorderCast: (workId: string, characterIds: string[]) =>
    api.put(`/admin/content/${workId}/cast-order`, { characterIds }),

  setAppearanceRole: (body: {
    workId: string
    characterId: string
    role: string
    editorId: string
  }) => api.put('/admin/links/role', body),

  getLog: (params: { month?: string; category?: string }) => api.get('/admin/log', { params }),

  /** Site news still in inboxes (News tab; admins only). */
  listNews: () => api.get('/admin/news'),

  /** Post news to every inbox as Lounge Keeper. */
  postNews: (body: { title: string; body: string }) => api.post('/admin/news', body),

  deleteNews: (id: string) => api.delete(`/admin/news/${id}`),

  /** Upload a news picture (form field `image`); returns `{ id, url }`. */
  uploadNewsImage: (formData: FormData) =>
    api.post('/admin/news-images', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),

  /** Users, views, visitors, clicks, and top lists for the last `days` days. */
  getMetrics: (days: number) => api.get('/admin/metrics', { params: { days } }),

  /** Feedback page submissions (bugs, feature requests); admins only. */
  listFeedback: (params: { type?: string; page?: number }) => api.get('/feedback', { params }),

  /** Reported forum posts and comments awaiting review, most-reported first. */
  listForumReports: (page: number) => api.get('/admin/forum-reports', { params: { page } }),

  countForumReports: () => api.get('/admin/forum-reports/count'),

  /** Close a post's or comment's open reports without deleting it. */
  dismissForumReports: (kind: 'post' | 'comment', id: string) =>
    api.post('/admin/forum-reports/dismiss', { kind, id }),

  listSyncChanges: (params: { outcome?: string; page?: number }) =>
    api.get('/admin/sync-changes', { params }),

  countSyncChanges: () => api.get('/admin/sync-changes/count'),

  /** revert: restore the old value and lock it; apply: unlock and take the sync's value. */
  resolveSyncChanges: (action: 'revert' | 'apply' | 'dismiss', ids: string[]) =>
    api.post(`/admin/sync-changes/${action}`, { ids }),

  listUsers: (params: { q?: string; filter?: string; page?: number }) =>
    api.get('/admin/users', { params }),

  /** Accounts deleted in Settings or by the inactive / unverified cleanups, newest first. */
  listDeletedUsers: (params: { q?: string; reason?: string; page?: number }) =>
    api.get('/admin/deleted-users', { params }),

  setUserRole: (id: string, role: 'user' | 'admin') => api.put(`/admin/users/${id}/role`, { role }),

  /** Badge-only roles; `roles` is the full list the user should have. */
  setCosmeticRoles: (id: string, roles: string[]) =>
    api.put(`/admin/users/${id}/cosmetic-roles`, { roles }),

  /** `duration`: 1h | 24h | 7d | 30d | permanent, or 'off' to unmute. */
  muteUser: (id: string, duration: string, reason?: string) =>
    api.post(`/admin/users/${id}/mute`, { duration, reason }),

  setBan: (id: string, banned: boolean, reason?: string) =>
    api.post(`/admin/users/${id}/ban`, { banned, reason }),
}

/** Public list of badge holders and accent pickers, with each one's avatar frame and accent. */
export const badgesAPI = {
  /** `fresh` skips the 60-second HTTP cache, right after the user changes their own. */
  list: (fresh = false) => api.get('/badges', fresh ? { params: { t: Date.now() } } : undefined),
}

export const watchlistAPI = {
  addToWatchlist: (data: WatchlistData) => api.post('/watchlist', data),

  getWatchlist: () => api.get('/watchlist'),

  updateWatchlistItem: (contentId: string, data: UpdateWatchlistData) =>
    api.put(`/watchlist/${contentId}`, data),

  removeFromWatchlist: (contentId: string) => api.delete(`/watchlist/${contentId}`),
}

/** Watchlist import from AniList, MyAnimeList, or TMDB (a background job the page polls). */
export const watchlistImportAPI = {
  start: (data: WatchlistImportRequest) => api.post('/watchlist/import', data),

  status: () => api.get('/watchlist/import'),

  /** Imported titles waiting on the user to pick a version. */
  conflicts: () => api.get('/watchlist/import/conflicts'),

  /** Pick versions: `choice` is an option key, or `keep` to leave the watchlist as is. */
  resolveConflicts: (choices: { contentId: string; choice: string }[]) =>
    api.post('/watchlist/import/conflicts', { choices }),
}

export const connectionsAPI = {
  /** Every site with the user's connection state. */
  list: () => api.get('/connections'),

  /** Where to send the user to approve AniLounge (TMDB returns them to `redirectTo`). */
  start: (provider: ConnectionProvider, redirectTo?: string) =>
    api.post(`/connections/${provider}/start`, { redirectTo }),

  /** What the site sent back: `code` + `state` (AniList, MAL) or `requestToken` (TMDB). */
  finish: (
    provider: ConnectionProvider,
    data: { code?: string; state?: string; requestToken?: string },
  ) => api.post(`/connections/${provider}/callback`, data),

  /** Pull a two-way site's recent changes now. */
  sync: (provider: ConnectionProvider) => api.post(`/connections/${provider}/sync`),

  disconnect: (provider: ConnectionProvider) => api.delete(`/connections/${provider}`),
}

/**
 * Builds a TMDB image URL, or returns MAL URLs unchanged (they are already absolute).
 * @param path - TMDB path, full HTTP URL, or empty.
 * @param size - TMDB size token (default `w500`).
 * @returns Image URL, or the local placeholder when `path` is empty.
 */
export const getImageUrl = (path: string, size = 'w500') => {
  if (!path) return POSTER_PLACEHOLDER
  if (path.startsWith('//')) return `https:${path}`
  if (path.startsWith('http://') && /myanimelist\.net/i.test(path)) {
    return `https://${path.slice('http://'.length)}`
  }
  if (path.startsWith('http')) return path

  return `https://image.tmdb.org/t/p/${size}${path}`
}

/**
 * Poster-sized TMDB/MAL image URL (`w500`).
 * @param path - Poster path or absolute URL.
 * @returns Image URL or placeholder.
 */
export const getPosterUrl = (path: string) => getImageUrl(path, 'w500')

/**
 * Backdrop-sized TMDB/MAL image URL (`w1280`).
 * @param path - Backdrop path or absolute URL.
 * @returns Image URL or placeholder.
 */
/**
 * Episode still TMDB image URL (`w300`).
 * @param path - Still path or absolute URL.
 * @returns Image URL or placeholder.
 */
export const getStillUrl = (path: string) => getImageUrl(path, 'w300')

/**
 * Cast profile TMDB image URL (`w185`).
 * @param path - Profile path or absolute URL.
 * @returns Image URL or placeholder.
 */
export const getProfileUrl = (path: string) => getImageUrl(path, 'w185')

/**
 * Maps genre objects/strings to names and drops the redundant `"Animation"` genre.
 * @param genres - Genre objects or name strings from TMDB/MAL.
 * @returns Display names excluding Animation.
 */
export const formatGenres = (genres: Array<{ id?: number; name?: string }> | string[]) => {
  if (!genres || !Array.isArray(genres)) return []

  return genres
    .map((genre) => {
      if (typeof genre === 'string') return genre
      if (typeof genre === 'object' && genre.name) return genre.name
      return 'Unknown'
    })
    .filter((genre) => genre !== 'Animation')
}

/**
 * Human-readable content-type label, including `"Special"` for MAL specials
 * and `"Character"` for catalog people.
 * @param contentType - `movie`, `tv`, `special`, or `character`.
 * @returns `"Movie"`, `"Series"`, `"Special"`, or `"Character"`.
 */
export const getContentTypeDisplay = (contentType: string) => {
  if (contentType === 'special') return 'Special'
  if (contentType === 'movie') return 'Movie'
  if (contentType === 'character') return 'Character'
  if (contentType === 'voice_actor') return 'Voice Actor'
  if (contentType === 'studio') return 'Studio'
  if (contentType === 'season') return 'Season'
  return 'Series'
}

/**
 * Whether this type is grouped with movies in catalog filters (includes specials).
 * @param contentType - `movie`, `tv`, `special`, or undefined.
 * @returns True for movies and specials.
 */
export const isMovieLike = (contentType?: string) =>
  contentType === 'movie' || contentType === 'special'

const ENTITY_KINDS = new Set(['character', 'voice_actor', 'studio'])

/**
 * Whether this row is a character, voice actor, or studio (not a watchable title).
 * @param item - Search or catalog row.
 */
export const isCatalogEntity = (item?: { entityType?: string; contentType?: string }) =>
  ENTITY_KINDS.has(item?.entityType || item?.contentType || '')

/**
 * Card badge label. Specials keep their own tag even though they live in Movies.
 * @param contentType - `movie`, `tv`, or `special`.
 * @returns `"Movie"`, `"Series"`, or `"Special"`.
 */
export const getCardContentTypeDisplay = getContentTypeDisplay

/**
 * Whether an item matches a Movies/TV/Series/Season/All filter; `"movie"` includes specials.
 * @param itemType - The item's `contentType`.
 * @param filter - Active type filter (`all`, `movie`, `tv`, …).
 * @returns True when the item should appear under that filter.
 */
export const matchesContentTypeFilter = (itemType: string | undefined, filter?: string) => {
  if (!filter || filter === 'all') return true
  if (ENTITY_KINDS.has(itemType || '')) return false
  if (filter === 'movie') return isMovieLike(itemType)
  // A season is a series' part: the TV filter keeps it. `series` is whole series only.
  if (filter === 'tv') return itemType === 'tv' || itemType === 'season'
  if (filter === 'series') return itemType === 'tv'
  return itemType === filter
}

/**
 * CSS class for poster type badges.
 * @param contentType - `movie`, `tv`, or `special`.
 * @returns `'movie-badge'`, `'tv-badge'`, or `'special-badge'`.
 */
export const getContentTypeBadgeClass = (contentType: string) => {
  if (contentType === 'tv' || contentType === 'season') return 'tv-badge'
  if (contentType === 'special') return 'special-badge'
  if (contentType === 'character') return 'character-badge'
  if (contentType === 'voice_actor') return 'voice-actor-badge'
  if (contentType === 'studio') return 'studio-badge'
  return 'movie-badge'
}

/**
 * Whether the watchlist should track episode progress.
 * Specials only track when they have more than one episode.
 * @param item - Content type plus episode counts.
 * @returns True for TV and multi-episode specials.
 */
export const tracksEpisodes = (item: {
  contentType?: string
  episodeCount?: number
  malEpisodes?: number
}) => {
  if (item.contentType === 'tv' || item.contentType === 'season') return true
  if (item.contentType === 'special') {
    return (item.episodeCount || item.malEpisodes || 0) > 1
  }
  return false
}

/**
 * Vue route name for a detail page; specials use `MovieDetails`.
 * @param item - Object with a `contentType` or `entityType`.
 * @returns The title, character, voice-actor, or studio details route.
 */
export const getDetailsRouteName = (item: { contentType?: string; entityType?: string }) => {
  const kind = item.entityType || item.contentType
  if (kind === 'character') return 'CharacterDetails'
  if (kind === 'voice_actor') return 'VoiceActorDetails'
  if (kind === 'studio') return 'StudioDetails'
  return item.contentType === 'tv' || item.contentType === 'season'
    ? 'TVShowDetails'
    : 'MovieDetails'
}

export default api

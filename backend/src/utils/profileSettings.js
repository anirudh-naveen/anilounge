/**
 * Profile customization and preference normalization.
 *
 * Layer: utils. Coerces client-supplied profile settings and preferences (favorite
 * genres, Search's series/seasons view) into the stored shape, dropping unknown keys
 * and bad values.
 */

import { BADGES, USER_FRAME } from './badges.js'

/** Profile tabs. A tab added later (Friends) joins existing profiles visible, at the end. */
export const PROFILE_TABS = ['favorites', 'watchlist', 'stats', 'forum', 'friends']
export const PROFILE_ACCENTS = ['coral', 'teal', 'violet', 'gold', 'rose', 'sky', 'silver']
/** A custom accent from the color wheel: `#rrggbb`. */
const HEX_ACCENT = /^#[0-9a-f]{6}$/i

/**
 * A preset accent name or a custom `#rrggbb` color (stored lowercase), else null.
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeAccent(value) {
  if (PROFILE_ACCENTS.includes(value)) return value
  if (typeof value === 'string' && HEX_ACCENT.test(value.trim())) return value.trim().toLowerCase()
  return null
}
/** Avatar frame picks: an emblem badge id or 'user' (plain ring); anything else (null) = automatic. */
const FRAME_CHOICES = [
  ...BADGES.filter((badge) => badge.emblem).map((badge) => badge.id),
  USER_FRAME,
]
export const PROFILE_HEADLINE_MAX = 80
export const PROFILE_BIO_MAX = 300
const PREFERENCE_LIST_MAX = 30

// accent null = never picked: the profile and avatar frame use the coral default.
export const DEFAULT_PROFILE_SETTINGS = Object.freeze({
  isPublic: true,
  accent: null,
  frame: null,
  headline: '',
  defaultTab: 'favorites',
  tabOrder: [...PROFILE_TABS],
  hiddenTabs: [],
  showConnections: true,
})

/**
 * Merge stored or submitted settings over the defaults.
 * Unknown tabs are dropped, missing tabs are appended to `tabOrder`, and at
 * least one tab always stays visible. `defaultTab` falls back to the first visible tab.
 *
 * @param {unknown} input - Raw settings object (DB JSON or request body).
 * @param {object} [base=DEFAULT_PROFILE_SETTINGS] - Values kept when `input` omits a key.
 * @returns {{ isPublic: boolean, accent: string | null, frame: string | null, headline: string, defaultTab: string, tabOrder: string[], hiddenTabs: string[], showConnections: boolean }}
 */
export function normalizeProfileSettings(input, base = DEFAULT_PROFILE_SETTINGS) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const pick = (key) => (raw[key] !== undefined ? raw[key] : base[key])

  const isPublic = typeof pick('isPublic') === 'boolean' ? pick('isPublic') : true
  const showConnections =
    typeof pick('showConnections') === 'boolean' ? pick('showConnections') : true
  const accent = normalizeAccent(pick('accent'))
  // Whether they still hold the badge is checked when the frame is shown (badgeService).
  // The old 'none' (no frame) is now the plain User ring.
  const frameInput = pick('frame') === 'none' ? USER_FRAME : pick('frame')
  const frame = FRAME_CHOICES.includes(frameInput) ? frameInput : null
  const headline =
    typeof pick('headline') === 'string'
      ? pick('headline').trim().slice(0, PROFILE_HEADLINE_MAX)
      : ''

  const orderInput = Array.isArray(pick('tabOrder')) ? pick('tabOrder') : []
  const tabOrder = [...new Set(orderInput.filter((tab) => PROFILE_TABS.includes(tab)))]
  for (const tab of PROFILE_TABS) if (!tabOrder.includes(tab)) tabOrder.push(tab)

  const hiddenInput = Array.isArray(pick('hiddenTabs')) ? pick('hiddenTabs') : []
  let hiddenTabs = [...new Set(hiddenInput.filter((tab) => PROFILE_TABS.includes(tab)))]
  if (hiddenTabs.length >= PROFILE_TABS.length) hiddenTabs = hiddenTabs.slice(0, -1)

  const visible = tabOrder.filter((tab) => !hiddenTabs.includes(tab))
  const defaultTab = visible.includes(pick('defaultTab')) ? pick('defaultTab') : visible[0]

  return { isPublic, accent, frame, headline, defaultTab, tabOrder, hiddenTabs, showConnections }
}

/** Search's Series tab: list each season, or whole series. Unset means seasons. */
export const SEARCH_VIEWS = ['seasons', 'series']

/**
 * Coerce the favorite genre list to trimmed, de-duplicated strings, and keep
 * `searchView` only when it is one of `SEARCH_VIEWS` (absent until the user picks one).
 * Favorite studios are not a preference: they are studio entities favorited from the
 * catalog, so any legacy `favoriteStudios` list is dropped.
 *
 * @param {unknown} input - Raw preferences object.
 * @returns {{ favoriteGenres: string[], searchView?: 'seasons' | 'series' }}
 */
export function normalizePreferences(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const clean = (list) =>
    [
      ...new Set(
        (Array.isArray(list) ? list : [])
          .filter((value) => typeof value === 'string')
          .map((value) => value.trim().slice(0, 60))
          .filter(Boolean),
      ),
    ].slice(0, PREFERENCE_LIST_MAX)
  return {
    favoriteGenres: clean(raw.favoriteGenres),
    ...(SEARCH_VIEWS.includes(raw.searchView) ? { searchView: raw.searchView } : {}),
  }
}

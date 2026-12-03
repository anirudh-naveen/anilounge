/**
 * content.ts — Pinia content store.
 *
 * Owns catalog lists, client-side search, watchlist, and detail cache used by
 * Home, Movies, TV, Search, and detail views.
 */

import { defineStore } from 'pinia'
import { ref, computed, shallowRef } from 'vue'
import { contentAPI, entityAPI, watchlistAPI, matchesContentTypeFilter } from '@/services/api'
import type { WatchlistData, WatchlistItem } from '@/types'
import {
  averageSeasonRating,
  summarizeSeasonStatuses,
  type WatchlistStatus,
} from '@/utils/watchlist'
import { isBacklogSave } from '@/composables/useBacklogMode'
import type { UnifiedContent } from '@/types/content'
import type { SortByOption, SortDirection } from '@/utils/sorting'
import {
  defaultCatalogFilters,
  hasActiveCatalogFilters,
  type CatalogFilters,
} from '@/utils/catalogFilters'
import { getSearchableTitles } from '@/utils/titles'
import type { MovieCatalogTab, TvCatalogTab } from '@/utils/catalogTabs'
import { haptic, noteGoodMoment, refreshWidgets } from '@/utils/nativeApp'

export type SearchFilters = CatalogFilters & {
  type: string
  sortBy: SortByOption
  sortDirection: SortDirection
}

/**
 * Default Search view filters (all types, 1–10 rating, any year/season/status/country, relevance descending).
 * @returns A fresh filter object (not shared across callers).
 */
export const defaultSearchFilters = (): SearchFilters => ({
  type: 'all',
  ...defaultCatalogFilters(),
  sortBy: 'relevance',
  sortDirection: 'desc',
})

/**
 * Whether any Search filter differs from `defaultSearchFilters()` (including sort).
 * Browse type is the Movies/Series toggle, so it is not treated as a filter.
 * @param filters - Current Search filter values.
 * @returns True when at least one filter is not at its default.
 */
export const hasActiveSearchFilters = (filters: SearchFilters): boolean => {
  const defaults = defaultSearchFilters()
  return (
    hasActiveCatalogFilters(filters) ||
    filters.sortBy !== defaults.sortBy ||
    filters.sortDirection !== defaults.sortDirection
  )
}

/** The catalog id a watchlist row points at (populated or not). */
const watchlistContentId = (item: WatchlistItem) =>
  typeof item.content === 'string' ? item.content : item.content?._id

/** Lowercased text with punctuation as spaces, for word-by-word title matching. */
const normalizeSearchText = (text: string) =>
  text
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** Aired or airing (not upcoming, not dated in the future). */
const isReleased = (season: Pick<UnifiedContent, 'malStatus' | 'releaseDate'>) =>
  season.malStatus !== 'not_yet_aired' &&
  !(season.releaseDate && new Date(season.releaseDate).getTime() > Date.now())

/** Sort key for a season in its series' guide: season number, then part. */
const seasonOrder = (season: Pick<UnifiedContent, 'seasonNumber' | 'partNumber'>) =>
  (season.seasonNumber ?? 0) * 1000 + (season.partNumber ?? 0)

export const useContentStore = defineStore('content', () => {
  // The whole catalog (~12k rows) for local search. Shallow: deep proxies on every row
  // cost memory and time that iOS Safari can't spare, and rows are only ever replaced.
  const allContent = shallowRef<UnifiedContent[]>([])
  const movies = ref<UnifiedContent[]>([])
  const tvShows = ref<UnifiedContent[]>([])
  const searchResults = ref<UnifiedContent[]>([])
  const currentContent = ref<UnifiedContent | null>(null)
  const watchlist = ref<WatchlistItem[]>([])

  const isLoading = ref(false)
  const moviesLoading = ref(false)
  const tvShowsLoading = ref(false)
  const watchlistLoaded = ref(false)
  const error = ref<string | null>(null)
  const pagination = ref({
    currentPage: 1,
    totalPages: 1,
    totalItems: 0,
    itemsPerPage: 20,
    hasNextPage: false,
    hasPrevPage: false,
  })

  const moviesPagination = ref({
    currentPage: 1,
    totalPages: 1,
    totalItems: 0,
    itemsPerPage: 20,
    hasNextPage: false,
    hasPrevPage: false,
  })

  const tvShowsPagination = ref({
    currentPage: 1,
    totalPages: 1,
    totalItems: 0,
    itemsPerPage: 20,
    hasNextPage: false,
    hasPrevPage: false,
  })

  const movieRails = ref({
    popular: [] as UnifiedContent[],
    theatres: [] as UnifiedContent[],
    upcoming: [] as UnifiedContent[],
  })
  const tvRails = ref({
    popular: [] as UnifiedContent[],
    airing: [] as UnifiedContent[],
    season: [] as UnifiedContent[],
    upcoming: [] as UnifiedContent[],
  })
  const movieRailsLoading = ref(false)
  const tvRailsLoading = ref(false)
  const movieRailsLoaded = ref(false)
  const tvRailsLoaded = ref(false)

  const lastSearchQuery = ref('')
  const searchFilters = ref<SearchFilters>(defaultSearchFilters())
  const searchAppliedFilters = ref<SearchFilters>(defaultSearchFilters())
  const searchPage = ref(1)
  const catalogSize = ref(0)

  /**
   * Fetches a catalog page into the matching list and pagination refs.
   * Movie/TV fetches leave `allContent` unchanged so mixed Home pages are not overwritten.
   * @param page - 1-based page index.
   * @param contentType - Which list to update (`movie`, `tv`, or `all`).
   * @param limit - Page size.
   * @param tab - Catalog tab (`popular`, `airing`, `theatres`, `upcoming`); ignored for mixed lists.
   * @returns The API payload (`success`, `data`, `pagination`).
   */
  const getContent = async (
    page = 1,
    contentType?: 'movie' | 'tv' | 'all',
    limit = 20,
    tab?: MovieCatalogTab | TvCatalogTab,
  ) => {
    try {
      if (contentType === 'movie') {
        moviesLoading.value = true
      } else if (contentType === 'tv') {
        tvShowsLoading.value = true
      }

      error.value = null

      const params: Record<string, string | number> = { page, limit }
      if (contentType && contentType !== 'all') {
        params.type = contentType
      }
      if ((contentType === 'tv' || contentType === 'movie') && tab && tab !== 'popular') {
        params.tab = tab
      }

      const response = await contentAPI.getContent(params)

      if (response.data.success) {
        if (contentType === 'all' || !contentType) {
          allContent.value = response.data.data
          pagination.value = response.data.pagination
        }

        if (contentType === 'movie') {
          movies.value = response.data.data
          moviesPagination.value = response.data.pagination
        } else if (contentType === 'tv') {
          tvShows.value = response.data.data
          tvShowsPagination.value = response.data.pagination
        } else if (contentType === 'all' || !contentType) {
          const movieItems: UnifiedContent[] = []
          const tvItems: UnifiedContent[] = []

          for (const item of response.data.data) {
            if (item.contentType === 'tv') {
              tvItems.push(item)
            } else {
              movieItems.push(item)
            }
          }

          movies.value = movieItems
          tvShows.value = tvItems
        }
      }

      return response.data
    } catch (err: unknown) {
      console.error('Error fetching content:', err)
      error.value = err instanceof Error ? err.message : 'Failed to fetch content'
      throw err
    } finally {
      if (contentType === 'movie') {
        moviesLoading.value = false
      } else if (contentType === 'tv') {
        tvShowsLoading.value = false
      }
    }
  }

  const RAIL_LIMIT = 16

  const fetchCatalogList = async (
    contentType: 'movie' | 'tv',
    tab?: MovieCatalogTab | TvCatalogTab,
  ) => {
    const params: Record<string, string | number> = {
      page: 1,
      limit: RAIL_LIMIT,
      type: contentType,
    }
    if (tab && tab !== 'popular') params.tab = tab
    // One retry: a fresh page load (most often on iOS, on cellular or while the tab is
    // backgrounded) can drop a request, which would otherwise leave the rail empty.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await contentAPI.getContent(params)
        if (!response.data.success) throw new Error('Failed to load the catalog')
        return response.data.data as UnifiedContent[]
      } catch (err) {
        if (attempt >= 1) throw err
        await new Promise((resolve) => setTimeout(resolve, 800))
      }
    }
  }

  /**
   * Loads the Search browse rails for movies or series without overwriting
   * the paginated Movies/TV catalog lists.
   * @param contentType - Which rails to fill (`movie` or `tv`).
   * @param force - When true, refetch even if that type is already cached.
   */
  const railsInFlight: Partial<Record<'movie' | 'tv', Promise<void>>> = {}

  const loadCatalogRails = (contentType: 'movie' | 'tv', force = false): Promise<void> => {
    const pending = railsInFlight[contentType]
    if (pending && !force) return pending
    const run = fetchCatalogRails(contentType, force).finally(() => {
      if (railsInFlight[contentType] === run) delete railsInFlight[contentType]
    })
    railsInFlight[contentType] = run
    return run
  }

  const fetchCatalogRails = async (contentType: 'movie' | 'tv', force: boolean) => {
    if (contentType === 'movie') {
      if (movieRailsLoaded.value && !force) return
      movieRailsLoading.value = true
      try {
        const [popular, theatres, upcoming] = await Promise.all([
          fetchCatalogList('movie'),
          fetchCatalogList('movie', 'theatres'),
          fetchCatalogList('movie', 'upcoming'),
        ])
        movieRails.value = { popular, theatres, upcoming }
        movieRailsLoaded.value = true
      } finally {
        movieRailsLoading.value = false
      }
      return
    }

    if (tvRailsLoaded.value && !force) return
    tvRailsLoading.value = true
    try {
      const [popular, airing, season, upcoming] = await Promise.all([
        fetchCatalogList('tv'),
        fetchCatalogList('tv', 'airing'),
        fetchCatalogList('tv', 'season'),
        fetchCatalogList('tv', 'upcoming'),
      ])
      tvRails.value = { popular, airing, season, upcoming }
      tvRailsLoaded.value = true
    } finally {
      tvRailsLoading.value = false
    }
  }

  // Pull the full catalog once so search can run locally instead of hitting /search.
  // Seasons come as their own rows, so search lists them beside their series.
  // The catalog is larger than one page, so the rest is fetched in parallel; callers
  // share one in-flight load, and a failed load can be retried by the next caller.
  const CATALOG_PAGE = 10000
  let fullCatalogLoaded = false
  let fullCatalogInFlight: Promise<void> | null = null

  const loadFullCatalog = async () => {
    const fetchPage = (page: number) =>
      contentAPI.getContent({ page, limit: CATALOG_PAGE, seasons: 1 })
    const first = await fetchPage(1)
    if (!first.data.success) throw new Error('Failed to load the catalog')
    const totalPages = Number(first.data.pagination?.totalPages) || 1
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => fetchPage(i + 2)),
    )
    const seen = new Set<string>()
    const rows: UnifiedContent[] = []
    for (const response of [first, ...rest]) {
      for (const item of (response.data.data || []) as UnifiedContent[]) {
        if (seen.has(item._id)) continue
        seen.add(item._id)
        rows.push(item)
      }
    }
    allContent.value = rows
    catalogSize.value = rows.length
    fullCatalogLoaded = true
  }

  const ensureFullCatalog = (): Promise<void> => {
    if (fullCatalogLoaded) return Promise.resolve()
    if (!fullCatalogInFlight) {
      fullCatalogInFlight = loadFullCatalog().finally(() => {
        fullCatalogInFlight = null
      })
    }
    return fullCatalogInFlight
  }

  /**
   * Filters and ranks `allContent` locally (after ensuring the catalog is loaded).
   * Punctuation is stripped so queries like "spider man" match "Spider-Man".
   * @param query - Free-text search string.
   * @param contentType - Optional type filter (`movie`, `tv`, or `all`).
   * @param page - 1-based page when `limit` is set.
   * @param limit - Optional page size; omit to return every match.
   * @returns `{ success, data: { content, pagination } }`.
   */
  const searchContent = async (
    query: string,
    contentType?: 'movie' | 'tv' | 'all',
    page = 1,
    limit?: number,
  ) => {
    try {
      isLoading.value = true
      error.value = null
      lastSearchQuery.value = query

      await ensureFullCatalog()

      let filteredResults = allContent.value

      if (contentType && contentType !== 'all') {
        filteredResults = filteredResults.filter((item) =>
          matchesContentTypeFilter(item.contentType, contentType),
        )
      }

      const searchTerm = query.toLowerCase().trim()
      if (searchTerm) {
        const searchWords = normalizeSearchText(searchTerm).split(' ')
        // Each item's text is built once: the sort below compares every item many times.
        const keys = new Map<UnifiedContent, { titles: string[]; genres: string }>()

        filteredResults = filteredResults.filter((item) => {
          const titles = getSearchableTitles(item).map((title) => title.toLowerCase())
          const normalizedTitles = titles.map(normalizeSearchText)
          const genres = (item.genres || [])
            .map((g) => (typeof g === 'string' ? g : g.name || ''))
            .join(' ')
            .toLowerCase()
          const overview = item.overview?.toLowerCase() || ''
          const studios = (item.studios || []).join(' ').toLowerCase()

          const directMatch =
            titles.some((title) => title.includes(searchTerm)) ||
            genres.includes(searchTerm) ||
            overview.includes(searchTerm) ||
            studios.includes(searchTerm)

          const allWordsInTitle = searchWords.every((word) =>
            normalizedTitles.some((title) => title.includes(word)),
          )

          if (!directMatch && !allWordsInTitle) return false
          keys.set(item, { titles, genres })
          return true
        })

        // Exact title, then prefix, then substring, then genre, then unified score.
        const rank = (item: UnifiedContent) => {
          const { titles, genres } = keys.get(item)!
          return [
            titles.includes(searchTerm),
            titles.some((title) => title.startsWith(searchTerm)),
            titles.some((title) => title.includes(searchTerm)),
            genres.split(' ').some((genre) => genre === searchTerm),
            genres.includes(searchTerm),
          ]
        }
        const ranks = new Map(filteredResults.map((item) => [item, rank(item)]))
        filteredResults.sort((a, b) => {
          const aRank = ranks.get(a)!
          const bRank = ranks.get(b)!
          for (let i = 0; i < aRank.length; i++) {
            if (aRank[i] !== bRank[i]) return aRank[i] ? -1 : 1
          }
          return (b.unifiedScore || 0) - (a.unifiedScore || 0)
        })
      } else {
        filteredResults.sort((a, b) => (b.unifiedScore || 0) - (a.unifiedScore || 0))
      }

      // Voice actor and studio names are not results themselves; a match pulls in
      // the catalog titles they are credited on, after the direct title matches.
      if (searchTerm) {
        try {
          const entityResponse = await entityAPI.search({
            q: query,
            type: 'all',
            limit: 24,
          })
          const entityHits = (entityResponse.data?.data || []) as UnifiedContent[]
          const creditedIds = new Set<string>()
          const studioIds = new Set<string>()
          const studioNames = new Set<string>()
          for (const hit of entityHits) {
            if (hit.entityType === 'voice_actor') {
              for (const row of hit.appearances || []) {
                const id = typeof row.content === 'string' ? row.content : row.content?._id
                if (id) creditedIds.add(String(id))
              }
            } else if (hit.entityType === 'studio') {
              studioIds.add(String(hit._id))
              getSearchableTitles(hit).forEach((name) => studioNames.add(name.toLowerCase()))
            }
          }

          if (creditedIds.size || studioIds.size) {
            const seen = new Set(filteredResults.map((item) => item._id))
            const credited = allContent.value.filter(
              (item) =>
                !seen.has(item._id) &&
                matchesContentTypeFilter(item.contentType, contentType) &&
                (creditedIds.has(item._id) ||
                  (item.studioEntities || []).some((studio) => studioIds.has(String(studio._id))) ||
                  (item.studios || []).some((studio) => studioNames.has(studio.toLowerCase()))),
            )
            credited.sort((a, b) => (b.unifiedScore || 0) - (a.unifiedScore || 0))
            filteredResults = [...filteredResults, ...credited]
          }
        } catch (entityError) {
          console.error('Entity search failed:', entityError)
        }
      }

      const totalItems = filteredResults.length
      const pageSize = limit && limit > 0 ? limit : totalItems
      const startIndex = limit && limit > 0 ? (page - 1) * limit : 0
      const pagedResults =
        limit && limit > 0 ? filteredResults.slice(startIndex, startIndex + limit) : filteredResults

      searchResults.value = pagedResults
      pagination.value = {
        currentPage: page,
        totalPages: pageSize > 0 ? Math.ceil(totalItems / pageSize) : 1,
        totalItems,
        itemsPerPage: pageSize || totalItems,
        hasNextPage: Boolean(limit && limit > 0 && page * limit < totalItems),
        hasPrevPage: page > 1,
      }

      return {
        success: true,
        data: {
          content: pagedResults,
          pagination: pagination.value,
        },
      }
    } catch (err: unknown) {
      console.error('Error searching content:', err)
      error.value = err instanceof Error ? err.message : 'Search failed'
      throw err
    } finally {
      isLoading.value = false
    }
  }

  /**
   * Adds an item to the watchlist, then force-reloads the list. In backlog mode the save
   * is flagged so it doesn't count toward today's watch time.
   * @param contentId - Mongo content id.
   * @param status - Watch status (default `plan_to_watch`).
   * @param rating - Optional user rating.
   * @param currentEpisode - Optional episode progress.
   * @param currentSeason - Optional season progress.
   * @param notes - Optional notes.
   * @param details - Optional start/finish dates and rewatch count.
   * @returns `true` on success.
   */
  const addToWatchlist = async (
    contentId: string,
    status: WatchlistStatus = 'plan_to_watch',
    rating?: number,
    currentEpisode?: number,
    currentSeason?: number,
    notes?: string,
    details?: Pick<WatchlistData, 'startedOn' | 'completedOn' | 'rewatchCount'>,
  ) => {
    try {
      const response = await watchlistAPI.addToWatchlist({
        contentId,
        status,
        rating,
        currentEpisode,
        currentSeason,
        notes,
        ...details,
        ...(isBacklogSave() ? { backlog: true } : {}),
      })

      if (response.data.success) {
        haptic()
        refreshWidgets()
        noteGoodMoment()
        await loadWatchlist(true)
      }

      return true
    } catch (err: unknown) {
      console.error('Error in addToWatchlist:', err)
      error.value = err instanceof Error ? err.message : 'Failed to add to watchlist'
      throw err
    }
  }

  /**
   * Patches one watchlist row in place instead of reloading the whole list (flagged as a
   * backlog save in backlog mode).
   * `item.content` may be a populated document or a bare id string.
   * @param contentId - Mongo content id.
   * @param updates - Fields to merge onto the existing item.
   * @returns `true` on success.
   */
  const updateWatchlistItem = async (contentId: string, updates: Partial<WatchlistItem>) => {
    try {
      const response = await watchlistAPI.updateWatchlistItem(contentId, {
        ...updates,
        ...(isBacklogSave() ? { backlog: true } : {}),
      })

      if (response.data.success) {
        const itemIndex = watchlist.value.findIndex(
          (item) => watchlistContentId(item) === contentId,
        )

        if (itemIndex !== -1) {
          const existingItem = watchlist.value[itemIndex]
          // The server fills in start/finish dates left empty, so take those from its reply.
          const saved = response.data.data as Partial<WatchlistItem> | undefined
          const serverDates = saved
            ? { startedOn: saved.startedOn ?? null, completedOn: saved.completedOn ?? null }
            : {}
          watchlist.value[itemIndex] = {
            ...existingItem,
            ...updates,
            ...serverDates,
          } as WatchlistItem
        }
        refreshWidgets()
        noteGoodMoment()
      }

      return true
    } catch (err: unknown) {
      error.value = err instanceof Error ? err.message : 'Failed to update watchlist item'
      throw err
    }
  }

  /**
   * Removes an item from the watchlist, then force-reloads the list.
   * @param contentId - Mongo content id.
   * @returns `true` on success.
   */
  const removeFromWatchlist = async (contentId: string) => {
    try {
      const response = await watchlistAPI.removeFromWatchlist(contentId)

      if (response.data.success) {
        refreshWidgets()
        await loadWatchlist(true)
      }

      return true
    } catch (err: unknown) {
      error.value = err instanceof Error ? err.message : 'Failed to remove from watchlist'
      throw err
    }
  }

  /**
   * Loads the signed-in user's watchlist. Skips the request if already loaded unless forced.
   * @param forceReload - When true, fetch even if `watchlistLoaded` is set.
   */
  const loadWatchlist = async (forceReload = false) => {
    if (watchlistLoaded.value && !forceReload) {
      return
    }

    try {
      const response = await watchlistAPI.getWatchlist()

      if (response.data.success) {
        watchlist.value = response.data.data
        watchlistLoaded.value = true
      }
    } catch (err: unknown) {
      console.error('Error loading watchlist:', err)
      error.value = err instanceof Error ? err.message : 'Failed to load watchlist'
    }
  }

  /** Watchlist rows by content id (first row wins, like a linear find). */
  const watchlistById = computed(() => {
    const byId = new Map<string, WatchlistItem>()
    for (const item of watchlist.value) {
      const id = watchlistContentId(item)
      if (id && !byId.has(id)) byId.set(id, item)
    }
    return byId
  })

  const isInWatchlist = computed(() => (contentId: string) => watchlistById.value.has(contentId))

  const getWatchlistItem = computed(() => (contentId: string) => watchlistById.value.get(contentId))

  /** Watchlist rows for seasons, by their series id. */
  const seasonRowsBySeries = computed(() => {
    const bySeries = new Map<string, WatchlistItem[]>()
    for (const item of watchlist.value) {
      const seriesId = typeof item.content === 'string' ? null : item.content?.seriesId
      if (!seriesId) continue
      bySeries.set(seriesId, [...(bySeries.get(seriesId) || []), item])
    }
    return bySeries
  })

  /** Season rows' ids in the loaded catalog, by their series id. */
  const catalogSeasonsBySeries = computed(() => {
    const bySeries = new Map<string, string[]>()
    for (const item of allContent.value) {
      if (item.contentType === 'season' && item.seriesId) {
        bySeries.set(item.seriesId, [...(bySeries.get(item.seriesId) || []), item._id])
      }
    }
    return bySeries
  })

  /** Released seasons in the loaded catalog, counted by their series id. */
  const catalogReleasedSeasons = computed(() => {
    const counts = new Map<string, number>()
    for (const item of allContent.value) {
      if (item.contentType === 'season' && item.seriesId && isReleased(item)) {
        counts.set(item.seriesId, (counts.get(item.seriesId) || 0) + 1)
      }
    }
    return counts
  })

  /** Each series' first season id (lowest season, then part) in the loaded catalog. */
  const catalogFirstSeason = computed(() => {
    const first = new Map<string, UnifiedContent>()
    for (const item of allContent.value) {
      if (item.contentType !== 'season' || !item.seriesId) continue
      const current = first.get(item.seriesId)
      if (!current || seasonOrder(item) < seasonOrder(current)) first.set(item.seriesId, item)
    }
    return new Map([...first].map(([seriesId, season]) => [seriesId, season._id]))
  })

  /** Whether a watchlist row is its series' first season. */
  const isFirstSeason = (item: WatchlistItem) => {
    const content = typeof item.content === 'string' ? null : item.content
    if (!content?.seriesId) return false
    const known = catalogFirstSeason.value.get(content.seriesId)
    if (known) return known === content._id
    return (content.seasonNumber ?? 1) <= 1 && (content.partNumber ?? 1) <= 1
  }

  /**
   * Whether a series is tracked season by season (it has season rows), so it is never
   * added to the watchlist itself.
   */
  const hasSeasonRows = computed(
    () => (item: Pick<UnifiedContent, '_id' | 'contentType' | 'hasSeasons'>) =>
      item.contentType === 'tv' &&
      Boolean(
        item.hasSeasons ||
          catalogSeasonsBySeries.value.has(item._id) ||
          seasonRowsBySeries.value.has(item._id),
      ),
  )

  /**
   * The only season of a one-season series, which its card stands for (search lists the
   * series alone, and its watchlist saves go to that season). Null for anything else.
   */
  const getSoleSeasonId = computed(
    () =>
      (item: Pick<UnifiedContent, '_id' | 'contentType' | 'soleSeasonId'>): string | null => {
        if (item.contentType !== 'tv') return null
        const seasons = catalogSeasonsBySeries.value.get(item._id)
        if (seasons) return seasons.length === 1 ? (seasons[0] ?? null) : null
        return item.soleSeasonId || null
      },
  )

  /**
   * A title's watchlist status: its own row's, or for a series tracked season by
   * season, a summary of its seasons' (so series pages and cards match the watchlist).
   * Summed up by `summarizeSeasonStatuses` (Completed only once all its seasons are).
   */
  const getWatchlistStatus = computed(
    () =>
      (contentId: string): WatchlistStatus | undefined =>
        watchlistById.value.get(contentId)?.status ??
        summarizeSeasonStatuses(
          (seasonRowsBySeries.value.get(contentId) || []).map((item) => ({
            status: item.status,
            first: isFirstSeason(item),
            released: typeof item.content === 'string' || isReleased(item.content),
          })),
          catalogReleasedSeasons.value.get(contentId),
        ),
  )

  /**
   * The user's rating of a title: for a series tracked season by season, the average of
   * the seasons they rated (its own row, kept by the server, holds no rating of its own);
   * otherwise its own row's.
   */
  const getWatchlistRating = computed(() => (contentId: string): number | undefined => {
    const seasons = seasonRowsBySeries.value.get(contentId)
    if (seasons?.length) return averageSeasonRating(seasons.map((item) => item.rating))
    return watchlistById.value.get(contentId)?.rating
  })

  /** A series' season rows on the watchlist, in guide order (empty when none). */
  const getSeasonRows = computed(
    () =>
      (seriesId: string): WatchlistItem[] =>
        [...(seasonRowsBySeries.value.get(seriesId) || [])].sort((a, b) => {
          const left = typeof a.content === 'string' ? null : a.content
          const right = typeof b.content === 'string' ? null : b.content
          return (left ? seasonOrder(left) : 0) - (right ? seasonOrder(right) : 0)
        }),
  )

  const savedScrollPositions = ref<Record<string, number>>({})

  /**
   * Records `window.scrollY` under a route/view key for later restore.
   * @param key - Scroll-position bucket (usually a route name).
   */
  const saveScrollPosition = (key: string) => {
    savedScrollPositions.value[key] = window.scrollY
  }

  /**
   * Restores a previously saved scroll offset.
   * @param key - Scroll-position bucket.
   * @returns True if a saved position existed and was applied.
   */
  const restoreScrollPosition = (key: string) => {
    const savedPosition = savedScrollPositions.value[key]
    if (savedPosition !== undefined) {
      window.scrollTo(0, savedPosition)
      return true
    }
    return false
  }

  const clearAllScrollPositions = () => {
    savedScrollPositions.value = {}
  }

  const scrollToTop = () => {
    window.scrollTo(0, 0)
  }

  const clearSearchResults = () => {
    searchResults.value = []
    lastSearchQuery.value = ''
    searchFilters.value = defaultSearchFilters()
    searchAppliedFilters.value = defaultSearchFilters()
    searchPage.value = 1
  }

  const contentDetailsCache = new Map<string, UnifiedContent>()

  /**
   * Stores an item in the detail cache, optionally promoting it to `currentContent`.
   * @param item - Catalog document to cache.
   * @param setAsCurrent - When true, also set `currentContent`.
   */
  const cacheContent = (item?: UnifiedContent | null, setAsCurrent = false) => {
    if (item?._id) {
      contentDetailsCache.set(item._id, item)
      if (setAsCurrent) {
        currentContent.value = item
      }
    }
  }

  /**
   * Looks up a catalog item by id in current, cache, then list refs.
   * @param id - Mongo content id.
   * @returns The first matching document, or `undefined`.
   */
  const findContentById = (id: string): UnifiedContent | undefined => {
    if (currentContent.value?._id === id) return currentContent.value
    return (
      contentDetailsCache.get(id) ||
      movies.value.find((item) => item._id === id) ||
      tvShows.value.find((item) => item._id === id) ||
      movieRails.value.popular.find((item) => item._id === id) ||
      movieRails.value.theatres.find((item) => item._id === id) ||
      movieRails.value.upcoming.find((item) => item._id === id) ||
      tvRails.value.popular.find((item) => item._id === id) ||
      tvRails.value.airing.find((item) => item._id === id) ||
      tvRails.value.season.find((item) => item._id === id) ||
      tvRails.value.upcoming.find((item) => item._id === id) ||
      searchResults.value.find((item) => item._id === id) ||
      allContent.value.find((item) => item._id === id)
    )
  }

  return {
    allContent,
    movies,
    tvShows,
    movieRails,
    tvRails,
    searchResults,
    watchlist,
    isLoading,
    moviesLoading,
    tvShowsLoading,
    movieRailsLoading,
    tvRailsLoading,
    error,
    pagination,
    moviesPagination,
    tvShowsPagination,
    lastSearchQuery,
    searchFilters,
    searchAppliedFilters,
    searchPage,

    getContent,
    loadCatalogRails,
    searchContent,
    ensureFullCatalog,
    addToWatchlist,
    updateWatchlistItem,
    removeFromWatchlist,
    loadWatchlist,
    watchlistLoaded,

    isInWatchlist,
    getWatchlistItem,
    getWatchlistStatus,
    getWatchlistRating,
    getSeasonRows,
    hasSeasonRows,
    getSoleSeasonId,
    catalogSeasonsBySeries,

    findContentById,
    cacheContent,

    saveScrollPosition,
    restoreScrollPosition,
    clearAllScrollPositions,
    scrollToTop,

    clearSearchResults,
  }
})

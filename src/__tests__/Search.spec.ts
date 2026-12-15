import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import Search from '@/views/Search.vue'
import { defaultSearchFilters, hasActiveSearchFilters, useContentStore } from '@/stores/content'
import type { UnifiedContent } from '@/types/content'
import { authAPI, contentAPI, entityAPI } from '@/services/api'
import { useAuthStore } from '@/stores/auth'
import type { User } from '@/types'

const toastInfo = vi.fn()

vi.mock('vue-toastification', () => ({
  useToast: () => ({ error: vi.fn(), info: toastInfo }),
}))

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>()
  return {
    ...actual,
    contentAPI: {
      ...actual.contentAPI,
      getContent: vi.fn().mockResolvedValue({
        data: { success: true, data: [], pagination: { totalItems: 0 } },
      }),
    },
    entityAPI: {
      ...actual.entityAPI,
      search: vi.fn().mockResolvedValue({ data: { success: true, data: [] } }),
      browse: vi.fn(),
    },
  }
})

const mountPage = async (path = '/search') => {
  const pinia = createPinia()
  setActivePinia(pinia)

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/search', name: 'search', component: Search },
      { path: '/movies', name: 'movies', component: { template: '<div />' } },
      { path: '/tv', name: 'tv', component: { template: '<div />' } },
    ],
  })
  await router.push(path)
  await router.isReady()

  const wrapper = mount(Search, {
    global: {
      plugins: [pinia, router],
      stubs: {
        PaginationNav: true,
        ContentHoverPreview: true,
        AiringBadge: true,
        ChatLauncher: true,
      },
    },
  })
  await flushPromises()
  return { wrapper, store: useContentStore(), router }
}

const openFilters = async (wrapper: Awaited<ReturnType<typeof mountPage>>['wrapper']) => {
  await wrapper.get('[data-testid="search-filters-toggle"]').trigger('click')
}

describe('hasActiveSearchFilters', () => {
  it('is false for the default filter set', () => {
    expect(hasActiveSearchFilters(defaultSearchFilters())).toBe(false)
  })

  it('is true when any filter differs from the defaults', () => {
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), genre: 'Action' })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), ratingMin: 3 })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), sortBy: 'rating' })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), year: '2024' })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), season: 'summer' })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), status: 'airing' })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), country: 'JP' })).toBe(true)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), type: 'movie' })).toBe(false)
    expect(hasActiveSearchFilters({ ...defaultSearchFilters(), type: 'tv' })).toBe(false)
  })
})

describe('Search empty query gating', () => {
  beforeEach(() => {
    toastInfo.mockClear()
    window.scrollTo = vi.fn()
  })

  it('keeps Search disabled when the query and filters are empty', async () => {
    const { wrapper, store } = await mountPage()
    const spy = vi.spyOn(store, 'searchContent')

    expect(wrapper.get('[data-testid="search-query"]').attributes('required')).toBeUndefined()
    expect(wrapper.get('[data-testid="search-submit"]').attributes('disabled')).toBeDefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(spy).not.toHaveBeenCalled()
  })

  it('allows Search with an empty query when a filter is set', async () => {
    const { wrapper, store } = await mountPage()
    const spy = vi.spyOn(store, 'searchContent').mockResolvedValue({
      success: true,
      data: { content: [], pagination: store.pagination },
    })

    await openFilters(wrapper)
    await wrapper.get('[data-testid="filter-genre"]').setValue('Action')
    expect(wrapper.get('[data-testid="search-submit"]').attributes('disabled')).toBeUndefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(spy).toHaveBeenCalledWith('', 'all')
    expect(store.searchAppliedFilters.genre).toBe('Action')
  })

  it('allows Search when a query is typed with default filters', async () => {
    const { wrapper, store } = await mountPage()
    const spy = vi.spyOn(store, 'searchContent').mockResolvedValue({
      success: true,
      data: { content: [], pagination: store.pagination },
    })

    await wrapper.get('[data-testid="search-query"]').setValue('naruto')
    expect(wrapper.get('[data-testid="search-submit"]').attributes('disabled')).toBeUndefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(spy).toHaveBeenCalledWith('naruto', 'all')
  })

  it('turns Search into Reset until the query changes, and Reset returns to the rails', async () => {
    const { wrapper, store } = await mountPage()
    vi.spyOn(store, 'searchContent').mockImplementation(async (query: string) => {
      store.lastSearchQuery = query
      return { success: true, data: { content: [], pagination: store.pagination } }
    })
    const submit = () => wrapper.get('[data-testid="search-submit"]')

    await wrapper.get('[data-testid="search-query"]').setValue('naruto')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit().text()).toBe('Reset')
    expect(wrapper.find('.no-results').exists()).toBe(true)

    await wrapper.get('[data-testid="search-query"]').setValue('naruto shippuden')
    expect(submit().text()).toBe('Search')

    await wrapper.get('[data-testid="search-query"]').setValue('')
    expect(submit().text()).toBe('Reset')
    expect(submit().classes()).toContain('search-btn-reset')

    await wrapper.get('[data-testid="search-query"]').setValue('naruto')
    await submit().trigger('click')
    await flushPromises()
    expect((wrapper.get('[data-testid="search-query"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('.no-results').exists()).toBe(false)
    expect(submit().text()).toBe('Search')
  })

  it('allows Search with a status or a country of origin and no query', async () => {
    const { wrapper, store } = await mountPage()
    const spy = vi.spyOn(store, 'searchContent').mockResolvedValue({
      success: true,
      data: { content: [], pagination: store.pagination },
    })

    await openFilters(wrapper)
    expect(wrapper.get('[data-testid="filter-status"]').text()).toContain('Airing')
    expect(wrapper.get('[data-testid="filter-country"]').text()).toContain('Japan')

    await wrapper.get('[data-testid="filter-status"]').setValue('airing')
    expect(wrapper.get('[data-testid="search-submit"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-testid="filter-year"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-testid="filter-season"]').attributes('disabled')).toBeUndefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(spy).toHaveBeenCalledWith('', 'all')
    expect(store.searchAppliedFilters.status).toBe('airing')

    spy.mockClear()
    await wrapper.get('[data-testid="filter-status"]').setValue('all')
    await wrapper.get('[data-testid="filter-country"]').setValue('JP')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(store.searchAppliedFilters.country).toBe('JP')
  })

  it('lets year, season, and status be combined', async () => {
    const { wrapper } = await mountPage()
    await openFilters(wrapper)
    const yearSelect = wrapper.get('[data-testid="filter-year"]')
    const yearValue = yearSelect.findAll('option')[1]?.element.value
    expect(yearValue).toBeTruthy()

    await yearSelect.setValue(yearValue!)
    await wrapper.get('[data-testid="filter-season"]').setValue('summer')
    await wrapper.get('[data-testid="filter-status"]').setValue('completed')

    expect(wrapper.get('[data-testid="filter-year"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-testid="filter-season"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-testid="filter-status"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-testid="search-submit"]').attributes('disabled')).toBeUndefined()
    expect((yearSelect.element as HTMLSelectElement).value).toBe(yearValue)
    expect((wrapper.get('[data-testid="filter-season"]').element as HTMLSelectElement).value).toBe(
      'summer',
    )
    expect((wrapper.get('[data-testid="filter-status"]').element as HTMLSelectElement).value).toBe(
      'completed',
    )
  })

  it('filters results by status and country of origin', async () => {
    const { wrapper, store } = await mountPage()
    await openFilters(wrapper)
    const catalog = [
      {
        _id: 'airing-jp',
        title: 'Airing Japan Show',
        overview: 'Now on air',
        contentType: 'tv' as const,
        malStatus: 'currently_airing',
        malId: 11,
        genres: [],
      },
      {
        _id: 'done-us',
        title: 'Finished US Show',
        overview: 'Already over',
        contentType: 'tv' as const,
        malStatus: 'finished_airing',
        originCountries: ['US'],
        genres: [],
      },
      {
        _id: 'soon-jp',
        title: 'Upcoming Japan Show',
        overview: 'Not yet aired',
        contentType: 'tv' as const,
        malStatus: 'not_yet_aired',
        malId: 12,
        genres: [],
      },
    ]

    vi.spyOn(store, 'searchContent').mockImplementation(async () => {
      store.searchResults = catalog
      return { success: true, data: { content: catalog, pagination: store.pagination } }
    })

    await wrapper.get('[data-testid="browse-type-tv"]').trigger('click')
    await wrapper.get('[data-testid="filter-status"]').setValue('airing')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Airing Japan Show')
    expect(wrapper.text()).not.toContain('Finished US Show')
    expect(wrapper.text()).not.toContain('Upcoming Japan Show')

    await wrapper.get('[data-testid="filter-status"]').setValue('completed')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Finished US Show')
    expect(wrapper.text()).not.toContain('Airing Japan Show')
    expect(wrapper.text()).not.toContain('Upcoming Japan Show')

    await wrapper.get('[data-testid="filter-status"]').setValue('all')
    await wrapper.get('[data-testid="filter-country"]').setValue('US')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Finished US Show')
    expect(wrapper.text()).not.toContain('Airing Japan Show')
  })
})

describe('Search browse rails', () => {
  beforeEach(() => {
    window.scrollTo = vi.fn()
  })

  it('hosts the AI assistant launcher', async () => {
    const { wrapper } = await mountPage()
    expect(wrapper.find('chat-launcher-stub').exists()).toBe(true)
  })

  it('shows movie rails and keeps filters collapsed by default', async () => {
    const { wrapper } = await mountPage()

    expect(wrapper.get('[data-testid="browse-type-movie"]').attributes('aria-selected')).toBe(
      'true',
    )
    expect(wrapper.get('[data-testid="browse-rail-popular"]').text()).toContain(
      'Currently Trending',
    )
    expect(wrapper.get('[data-testid="browse-rail-theatres"]').text()).toContain('In Theatres Now')
    expect(wrapper.get('[data-testid="browse-rail-upcoming"]').text()).toContain(
      'Upcoming Highlights',
    )
    expect(wrapper.find('[data-testid="filter-genre"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="search-filters-toggle"]').attributes('aria-expanded')).toBe(
      'false',
    )
  })

  it('switches to series rails immediately', async () => {
    const { wrapper, router } = await mountPage()

    await wrapper.get('[data-testid="browse-type-tv"]').trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.query.type).toBe('tv')
    expect(wrapper.get('[data-testid="browse-type-tv"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.get('[data-testid="browse-rail-airing"]').text()).toContain('Airing Right Now')
    expect(wrapper.find('[data-testid="browse-rail-theatres"]').exists()).toBe(false)
  })

  it('reveals filters from the toolbar toggle', async () => {
    const { wrapper } = await mountPage()

    await openFilters(wrapper)

    expect(wrapper.get('[data-testid="search-filters-toggle"]').attributes('aria-expanded')).toBe(
      'true',
    )
    expect(wrapper.find('[data-testid="filter-genre"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Type:')
  })

  it('never shows characters, voice actors, or studios as results', async () => {
    const { wrapper, store } = await mountPage()
    const results = [
      { _id: 'm1', title: 'Spirited Away', contentType: 'movie' as const, genres: [] },
      { _id: 'c1', title: 'Chihiro Ogino', contentType: 'character', entityType: 'character' },
      { _id: 'va1', title: 'Rumi Hiiragi', contentType: 'voice_actor', entityType: 'voice_actor' },
      { _id: 's1', title: 'Studio Ghibli', contentType: 'studio', entityType: 'studio' },
    ] as unknown as UnifiedContent[]

    vi.spyOn(store, 'searchContent').mockImplementation(async () => {
      store.searchResults = results
      return { success: true, data: { content: results, pagination: store.pagination } }
    })

    await wrapper.get('input[type="text"], input[type="search"]').setValue('spirited')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Spirited Away')
    expect(wrapper.text()).not.toContain('Chihiro Ogino')
    expect(wrapper.text()).not.toContain('Rumi Hiiragi')
    expect(wrapper.text()).not.toContain('Studio Ghibli')
  })
})

describe('Search series and seasons modes', () => {
  beforeEach(() => {
    window.scrollTo = vi.fn()
    localStorage.clear()
  })

  const catalog = [
    { _id: 'aot', title: 'Attack on Titan', contentType: 'tv', genres: [] },
    {
      _id: 'aot-1',
      title: 'Attack on Titan S1',
      contentType: 'season',
      seriesId: 'aot',
      genres: [],
    },
    {
      _id: 'aot-2',
      title: 'Attack on Titan S2',
      contentType: 'season',
      seriesId: 'aot',
      genres: [],
    },
    { _id: 'fr', title: 'Frieren', contentType: 'tv', genres: [] },
    { _id: 'fr-1', title: 'Frieren Season', contentType: 'season', seriesId: 'fr', genres: [] },
  ] as unknown as UnifiedContent[]

  const searchTitles = async (path: string) => {
    const { wrapper, store, router } = await mountPage(path)
    store.allContent = catalog
    vi.spyOn(store, 'searchContent').mockImplementation(async () => {
      store.searchResults = catalog
      return { success: true, data: { content: catalog, pagination: store.pagination } }
    })
    await wrapper.get('[data-testid="search-query"]').setValue('a')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    return {
      wrapper,
      router,
      titles: () => wrapper.findAll('.result-title').map((t) => t.text()),
    }
  }

  it('lists seasons by default, keeping a one-season series as the series', async () => {
    const { titles } = await searchTitles('/search?type=tv')
    expect(titles()).toEqual(['Attack on Titan S1', 'Attack on Titan S2', 'Frieren'])
  })

  it('lists series in Series mode, with a one-season series only as the series', async () => {
    const { wrapper, titles } = await searchTitles('/search?type=tv')
    await wrapper.get('[data-testid="tv-view-series"]').trigger('click')
    await flushPromises()
    expect(titles()).toEqual(['Attack on Titan', 'Frieren'])
  })

  it('remembers picking Series for later searches on this device', async () => {
    const first = await searchTitles('/search?type=tv')
    await first.wrapper.get('[data-testid="tv-view-series"]').trigger('click')
    await flushPromises()
    expect(first.router.currentRoute.value.query.view).toBeUndefined()
    first.wrapper.unmount()

    const { titles } = await searchTitles('/search?type=tv')
    expect(titles()).toEqual(['Attack on Titan', 'Frieren'])
  })

  it("saves the pick to a signed-in user's preferences and follows the saved one", async () => {
    const update = vi.spyOn(authAPI, 'updateProfile').mockResolvedValue({} as never)
    const { wrapper, titles } = await searchTitles('/search?type=tv')
    const auth = useAuthStore()
    auth.token = 'token'
    auth.user = {
      id: 'u1',
      username: 'u1',
      email: 'u1@example.com',
      preferences: { favoriteGenres: [], searchView: 'series' },
    } as User
    await flushPromises()
    expect(titles()).toEqual(['Attack on Titan', 'Frieren'])

    await wrapper.get('[data-testid="tv-view-seasons"]').trigger('click')
    await flushPromises()
    expect(update).toHaveBeenCalledWith({ preferences: { searchView: 'seasons' } })
    expect(auth.user?.preferences?.searchView).toBe('seasons')
    expect(titles()).toEqual(['Attack on Titan S1', 'Attack on Titan S2', 'Frieren'])
    update.mockRestore()
  })

  it('lets ?view= in a link override the saved pick', async () => {
    const { titles } = await searchTitles('/search?type=tv&view=series')
    expect(titles()).toEqual(['Attack on Titan', 'Frieren'])
  })
})

describe('content store search', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('returns titles credited to matching voice actors and studios, not the people', async () => {
    const catalog = [
      { _id: 'm1', title: 'Spirited Away', contentType: 'movie', studios: ['Studio Ghibli'] },
      { _id: 'm2', title: 'Your Name', contentType: 'movie', studios: ['CoMix Wave Films'] },
      { _id: 't1', title: 'Frieren', contentType: 'tv', studios: ['Madhouse'] },
      { _id: 'm3', title: 'Paprika', contentType: 'movie', studios: ['Madhouse'] },
    ]
    vi.mocked(contentAPI.getContent).mockResolvedValueOnce({
      data: { success: true, data: catalog, pagination: { totalItems: catalog.length } },
    } as never)
    vi.mocked(entityAPI.search).mockResolvedValueOnce({
      data: {
        success: true,
        data: [
          {
            _id: 'va1',
            title: 'Mone Kamishiraishi',
            entityType: 'voice_actor',
            appearances: [{ content: 'm2' }, { content: { _id: 't1' } }],
          },
          { _id: 's1', title: 'Madhouse', entityType: 'studio', appearances: [] },
        ],
      },
    } as never)

    const store = useContentStore()
    await store.searchContent('kamishiraishi', 'movie')
    const ids = store.searchResults.map((item) => item._id)

    expect(ids).toEqual(expect.arrayContaining(['m2', 'm3']))
    expect(ids).not.toContain('va1')
    expect(ids).not.toContain('s1')
    expect(ids).not.toContain('m1')
    expect(ids).not.toContain('t1')
  })
})

describe('Search people tabs', () => {
  const page = (items: object[], extra: object = {}) =>
    ({
      data: {
        success: true,
        data: { items, page: 1, pageSize: 24, total: items.length, trending: true, ...extra },
      },
    }) as Awaited<ReturnType<typeof entityAPI.browse>>

  beforeEach(() => {
    window.scrollTo = vi.fn()
    vi.mocked(entityAPI.browse).mockReset()
    vi.mocked(entityAPI.browse).mockResolvedValue(
      page([
        {
          _id: 'c1',
          entityType: 'character',
          name: 'Uzumaki, Naruto',
          imagePath: '',
          subtitle: 'Naruto',
        },
      ]),
    )
  })

  it('shows trending characters with character filters instead of the catalog ones', async () => {
    const { wrapper } = await mountPage('/search?type=character')
    expect(entityAPI.browse).toHaveBeenCalledWith(expect.objectContaining({ type: 'character' }))
    expect(wrapper.get('[data-testid="people-results-character"]').text()).toContain(
      'Trending Characters',
    )
    expect(wrapper.text()).toContain('Naruto Uzumaki')

    await openFilters(wrapper)
    expect(wrapper.find('[data-testid="filter-role"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="filter-genre"]').exists()).toBe(false)
  })

  it('swaps in the voice actor filters and searches with them', async () => {
    vi.mocked(entityAPI.browse).mockResolvedValue(page([], { languages: ['Japanese', 'Korean'] }))
    const { wrapper, router } = await mountPage('/search?type=character')
    await wrapper.get('[data-testid="browse-type-voice"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query.type).toBe('voice')

    await openFilters(wrapper)
    expect(wrapper.find('[data-testid="filter-role"]').exists()).toBe(false)
    await wrapper.get('[data-testid="filter-dub-language"]').setValue('Korean')
    await wrapper.get('[data-testid="search-query"]').setValue('Kana')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(entityAPI.browse).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'voice_actor', q: 'Kana', language: 'Korean' }),
    )
  })
})

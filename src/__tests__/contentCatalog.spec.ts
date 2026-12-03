import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const getContent = vi.fn()

vi.mock('@/services/api', () => ({
  contentAPI: { getContent: (...args: unknown[]) => getContent(...args) },
  entityAPI: { search: vi.fn() },
  watchlistAPI: {},
  matchesContentTypeFilter: () => true,
}))

const { useContentStore } = await import('@/stores/content')

const page = (ids: string[], totalPages: number) => ({
  data: {
    success: true,
    data: ids.map((id) => ({ _id: id, title: id, contentType: 'movie' })),
    pagination: { totalPages, totalItems: 3 },
  },
})

describe('ensureFullCatalog', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    getContent.mockReset()
  })

  it('loads every page once and shares the in-flight load', async () => {
    getContent.mockImplementation(async ({ page: n }: { page: number }) =>
      n === 1 ? page(['a', 'b'], 2) : page(['b', 'c'], 2),
    )
    const store = useContentStore()

    await Promise.all([store.ensureFullCatalog(), store.ensureFullCatalog()])
    await store.ensureFullCatalog()

    expect(getContent).toHaveBeenCalledTimes(2)
    expect(store.allContent.map((item) => item._id)).toEqual(['a', 'b', 'c'])
  })

  it('retries on the next call after a failed load', async () => {
    getContent.mockRejectedValueOnce(new Error('Load failed'))
    getContent.mockResolvedValueOnce(page(['a'], 1))
    const store = useContentStore()

    await expect(store.ensureFullCatalog()).rejects.toThrow('Load failed')
    await store.ensureFullCatalog()

    expect(store.allContent).toHaveLength(1)
  })
})

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_LIST_LIMIT,
  MAX_SEARCH_LIST_LIMIT,
  clampListLimit,
  toSearchRow,
} from './catalogList.js'

describe('clampListLimit', () => {
  it('defaults to 20 for missing or invalid values', () => {
    assert.equal(clampListLimit(undefined), 20)
    assert.equal(clampListLimit('abc'), 20)
    assert.equal(clampListLimit('0'), 20)
    assert.equal(clampListLimit('-5'), 20)
  })

  it('caps ordinary lists', () => {
    assert.equal(clampListLimit('16'), 16)
    assert.equal(clampListLimit('1000000'), MAX_LIST_LIMIT)
  })

  it('allows the search list a larger page, still capped', () => {
    assert.equal(clampListLimit('10000', { searchList: true }), 10000)
    assert.equal(clampListLimit('1000000', { searchList: true }), MAX_SEARCH_LIST_LIMIT)
  })
})

describe('toSearchRow', () => {
  it('drops unused and empty fields, slims studios, and marks the row', () => {
    const row = toSearchRow({
      _id: 'a',
      title: 'A',
      overview: 'Kept for matching',
      trailer: { key: 'x' },
      backdropPath: '/b.jpg',
      nextEpisodeAirDate: null,
      tagline: '',
      genres: [],
      studioEntities: [{ _id: 's1', name: 'Pierrot', imagePath: '/p.png' }],
    })
    assert.deepEqual(row, {
      _id: 'a',
      title: 'A',
      overview: 'Kept for matching',
      studioEntities: [{ _id: 's1', name: 'Pierrot' }],
      summary: true,
    })
  })

  it('keeps zero and false values', () => {
    const row = toSearchRow({ _id: 'a', unifiedScore: 0, hasSeasons: false })
    assert.equal(row.unifiedScore, 0)
    assert.equal(row.hasSeasons, false)
  })
})

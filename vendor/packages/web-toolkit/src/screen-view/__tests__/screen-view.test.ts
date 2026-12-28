import { describe, expect, it } from 'vitest'

import { buildScreenViewEvent, extractCampaignDetails } from '../screen-view'

const BASE = 'https://www.example.com/hotels'

describe('extractCampaignDetails', () => {
  it('maps every utm_* parameter to its campaign parameter', () => {
    expect(
      extractCampaignDetails(
        `${BASE}?utm_source=Firebase&utm_medium=notification&utm_campaign=hotels&utm_term=rome&utm_content=מזמינים+מלון&utm_id=as434fds`,
      ),
    ).toEqual({
      source: 'Firebase',
      medium: 'notification',
      campaign: 'hotels',
      term: 'rome',
      content: 'מזמינים מלון',
      id: 'as434fds',
    })
  })

  it('omits the parameters the URL does not carry', () => {
    expect(extractCampaignDetails(`${BASE}?utm_source=newsletter&utm_medium=`)).toEqual({ source: 'newsletter' })
  })

  it('returns null without utm_source, even when other utm_* parameters are present', () => {
    expect(extractCampaignDetails(`${BASE}?utm_medium=cpc&foo=bar`)).toBeNull()
  })

  it('returns null for a malformed or relative URL', () => {
    expect(extractCampaignDetails('/hotels?utm_source=REL')).toBeNull()
    expect(extractCampaignDetails('')).toBeNull()
  })
})

describe('buildScreenViewEvent', () => {
  it('reports the title and the relative URL, without campaign parameters', () => {
    expect(buildScreenViewEvent({ title: 'Hotels', url: '/hotels?step=details&category=flights' })).toEqual({
      name: 'screen_view',
      params: { screen_name: 'Hotels', screen_class: '/hotels?step=details&category=flights' },
    })
  })

  it.each([
    ['https://www.example.com/hotels?id=1', '/hotels?id=1'],
    ['capacitor://localhost/hotels?id=1#top', '/hotels?id=1'],
    ['https://localhost/', '/'],
  ])('drops the origin and the hash of %s', (url, screenClass) => {
    expect(buildScreenViewEvent({ title: 'x', url }).params.screen_class).toBe(screenClass)
  })

  it('adds the campaign of the link that opened the screen', () => {
    const campaign = extractCampaignDetails(`${BASE}?utm_source=pushwoosh&utm_id=as434fds`)

    expect(buildScreenViewEvent({ title: 'Hotels', url: '/hotels', campaign }).params).toEqual({
      screen_name: 'Hotels',
      screen_class: '/hotels',
      source: 'pushwoosh',
      id: 'as434fds',
    })
  })

  it('accepts the null campaign of a link without utm_source', () => {
    expect(buildScreenViewEvent({ title: 'Hotels', url: '/hotels', campaign: null }).params).toEqual({
      screen_name: 'Hotels',
      screen_class: '/hotels',
    })
  })
})

import { describe, expect, it, vi } from 'vitest'

import { buildScreenViewEvent, createScreenViewTracker, extractCampaignDetails } from '../screen-view'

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

  it.each([
    ['/hotels?utm_source=Firebase&utm_id=1', '/hotels'],
    ['/hotels?fld%5B0%5D=a+b&utm_source=x&to=%D7%90', '/hotels?fld%5B0%5D=a+b&to=%D7%90'],
    ['/hotels?my_utm_source=1', '/hotels?my_utm_source=1'],
  ])('drops utm_* from %s and keeps every other parameter as it was', (url, screenClass) => {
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

describe('createScreenViewTracker', () => {
  const LINK = `${BASE}?utm_source=Firebase&utm_id=1`
  const HOTELS = { title: 'Hotels', url: '/hotels' }
  const HOME = { title: 'Home', url: '/' }

  const setup = () => {
    const logEvent = vi.fn()

    const getSources = () => {
      return logEvent.mock.calls.map(([event]) => {
        return [event.params.screen_class, event.params.source]
      })
    }

    return { tracker: createScreenViewTracker({ logEvent }), getSources }
  }

  it('gives the campaign to the next screen only', () => {
    const { tracker, getSources } = setup()

    tracker.expectCampaign(LINK)
    tracker.trackScreen(HOTELS)
    tracker.trackScreen(HOME)

    expect(getSources()).toEqual([
      ['/hotels', 'Firebase'],
      ['/', undefined],
    ])
  })

  it('drops an unused campaign when a link without one follows', () => {
    const { tracker, getSources } = setup()

    tracker.expectCampaign(LINK)
    tracker.expectCampaign(BASE)
    tracker.trackScreen(HOTELS)

    expect(getSources()).toEqual([['/hotels', undefined]])
  })

  it('cancels its own campaign, not the one of a later link', () => {
    const { tracker, getSources } = setup()

    const cancelFirst = tracker.expectCampaign(LINK)

    tracker.expectCampaign(`${BASE}?utm_source=second`)
    cancelFirst()
    tracker.trackScreen(HOTELS)

    const cancelThird = tracker.expectCampaign(LINK)

    cancelThird()
    tracker.trackScreen(HOME)

    expect(getSources()).toEqual([
      ['/hotels', 'second'],
      ['/', undefined],
    ])
  })

  it('repeats the last screen for a link that points at it, once', () => {
    const { tracker, getSources } = setup()

    tracker.trackScreen(HOTELS)
    tracker.expectCampaign(LINK)
    tracker.repeatLastScreen()
    tracker.repeatLastScreen()

    expect(getSources()).toEqual([
      ['/hotels', undefined],
      ['/hotels', 'Firebase'],
    ])
  })

  it('keeps the campaign for the first screen when nothing was tracked yet', () => {
    const { tracker, getSources } = setup()

    tracker.expectCampaign(LINK)
    tracker.repeatLastScreen()
    tracker.trackScreen(HOTELS)

    expect(getSources()).toEqual([['/hotels', 'Firebase']])
  })
})

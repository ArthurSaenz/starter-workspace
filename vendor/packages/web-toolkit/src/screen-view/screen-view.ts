const CAMPAIGN_PARAM_BY_UTM_PARAM = {
  utm_source: 'source',
  utm_medium: 'medium',
  utm_campaign: 'campaign',
  utm_term: 'term',
  utm_content: 'content',
  utm_id: 'id',
} as const

type CampaignParam = (typeof CAMPAIGN_PARAM_BY_UTM_PARAM)[keyof typeof CAMPAIGN_PARAM_BY_UTM_PARAM]

export type CampaignDetails = Partial<Record<CampaignParam, string>>

export interface ScreenViewEvent {
  name: 'screen_view'
  params: { screen_name: string; screen_class: string } & CampaignDetails
}

interface BuildScreenViewEventArgs {
  title: string
  url: string
  campaign?: CampaignDetails | null
}

/** `URL.canParse` needs Safari 17, and the apps still run on iOS 15. */
const parseUrl = (url: string, base?: string): URL | null => {
  try {
    return new URL(url, base)
  } catch {
    return null
  }
}

/**
 * Maps the `utm_*` query parameters of an absolute URL to GA4 campaign parameters.
 *
 * @param url - The deep link or push URL that opened the app.
 * @returns The campaign, or null for a malformed URL or one without `utm_source` (GA4 ignores such a campaign).
 * @example
 *     extractCampaignDetails('https://site.com/hotels?utm_source=Firebase&utm_id=1') // { source: 'Firebase', id: '1' }
 */
export const extractCampaignDetails = (url: string): CampaignDetails | null => {
  const searchParams = parseUrl(url)?.searchParams

  if (!searchParams?.get('utm_source')) return null

  const details: CampaignDetails = {}

  for (const [utmParam, campaignParam] of Object.entries(CAMPAIGN_PARAM_BY_UTM_PARAM)) {
    const value = searchParams.get(utmParam)

    if (value) {
      details[campaignParam] = value
    }
  }

  return details
}

const toRelativeUrl = (url: string): string => {
  const parsed = parseUrl(url, 'https://localhost')

  if (!parsed) return url

  // Split by hand: `URLSearchParams` would re-encode the parameters that stay.
  const query = parsed.search
    .slice(1)
    .split('&')
    .filter((pair) => {
      return pair && !pair.startsWith('utm_')
    })
    .join('&')

  return query ? `${parsed.pathname}?${query}` : parsed.pathname
}

/**
 * Builds the manual GA4 `screen_view` of a native app, so its screens compare 1:1 with the website's pages.
 *
 * @param args - The screen to report.
 * @param args.title - The page title, identical to the website's `page_title`.
 * @param args.url - The page URL; only its path and query are sent, without the WebView origin and `utm_*`.
 * @param args.campaign - Pass it only for the screen a deep link or push opened, not for later screens.
 * @returns The event to hand to the Firebase plugin's `logEvent`.
 * @see https://firebase.google.com/docs/analytics/screenviews
 */
export const buildScreenViewEvent = (args: BuildScreenViewEventArgs): ScreenViewEvent => {
  const { title, url, campaign } = args

  return {
    name: 'screen_view',
    params: { ...campaign, screen_name: title, screen_class: toRelativeUrl(url) },
  }
}

type Screen = Pick<BuildScreenViewEventArgs, 'title' | 'url'>

interface CreateScreenViewTrackerArgs {
  logEvent: (event: ScreenViewEvent) => void
}

/**
 * Sends `screen_view` events and gives the campaign of a deep link or push to the one screen that link opened.
 *
 * @param args - The tracker's dependencies.
 * @param args.logEvent - Hands the event to the Firebase plugin.
 */
export const createScreenViewTracker = (args: CreateScreenViewTrackerArgs) => {
  const { logEvent } = args

  let lastScreen: Screen | null = null
  let pendingCampaign: CampaignDetails | null = null

  const trackScreen = (screen: Screen) => {
    const campaign = pendingCampaign

    lastScreen = screen
    pendingCampaign = null

    logEvent(buildScreenViewEvent({ ...screen, campaign }))
  }

  /** Call right before navigating to the link. The returned function drops the campaign if the user goes elsewhere. */
  const expectCampaign = (linkUrl: string) => {
    const campaign = extractCampaignDetails(linkUrl)

    pendingCampaign = campaign

    return () => {
      if (pendingCampaign === campaign) pendingCampaign = null
    }
  }

  /** For a link to the screen already open: no navigation follows, so nothing else would report the campaign. */
  const repeatLastScreen = () => {
    if (pendingCampaign && lastScreen) trackScreen(lastScreen)
  }

  return { trackScreen, expectCampaign, repeatLastScreen }
}

export type ScreenViewTracker = ReturnType<typeof createScreenViewTracker>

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

  return parsed ? parsed.pathname + parsed.search : url
}

/**
 * Builds the manual GA4 `screen_view` of a native app, so its screens compare 1:1 with the website's pages.
 *
 * @param args - The screen to report.
 * @param args.title - The page title, identical to the website's `page_title`.
 * @param args.url - The page URL; only its path and query are sent, never the WebView origin.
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

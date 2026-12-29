/** Public path of an endpoint, `{x}` for one path segment, to the full name of the Lambda behind it. */
export type Endpoints = Record<string, string>

export interface Brand {
  /** Lower-case id used in data source uids, tags and workgroup names: `hulyo`. */
  brand: string
  /** Capitalised name used in titles and the CloudWatch namespace prefix: `Hulyo`. */
  brandTitle: string
  /** Endpoints of the website API that `92-endpoints` offers, grouped by application. */
  applications: Record<string, Endpoints>
}

export interface RenderedFile {
  file: string
  content: string
}

const BRAND_TOKEN = '__BRAND__'
const BRAND_TITLE_TOKEN = '__BRAND_TITLE__'
const APPLICATIONS_TOKEN = '__APPLICATIONS__'
const LEFTOVER_TOKEN = /__(?:BRAND|APPLICATIONS)\w*/u

const NAME = /^[A-Za-z][\w-]*$/u
/** Narrow on purpose: paths and names go into a CSV option list, SQL and a regular expression unescaped. */
const ENDPOINT_PATH = /^\/api\/v1(?:\/(?:[\w-]+|\{\w+\}))+$/u

const entriesOf = (value: unknown): [string, unknown][] => {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : []
}

const parseEndpoints = (application: string, value: unknown): Endpoints => {
  if (!NAME.test(application)) {
    throw new Error(`"applications": "${application}" is not a valid application name`)
  }

  const entries = entriesOf(value)

  if (entries.length === 0) {
    throw new Error(`"applications.${application}" must list at least one endpoint`)
  }

  const endpoints: Endpoints = {}
  const lambdas = new Set<string>()

  for (const [path, lambda] of entries) {
    if (!ENDPOINT_PATH.test(path)) {
      throw new Error(`"applications.${application}": "${path}" is not a path such as "/api/v1/order/{orderId}"`)
    }

    if (typeof lambda !== 'string' || !NAME.test(lambda)) {
      throw new Error(`"applications.${application}": "${path}" needs a full Lambda name`)
    }

    if (lambdas.has(lambda)) {
      throw new Error(`"applications.${application}": "${lambda}" is listed twice`)
    }

    lambdas.add(lambda)
    endpoints[path] = lambda
  }

  return endpoints
}

const parseApplications = (value: unknown): Brand['applications'] => {
  const entries = entriesOf(value)

  if (entries.length === 0) {
    throw new Error('"applications" must list at least one application')
  }

  return Object.fromEntries(
    entries.map(([application, endpoints]) => {
      return [application, parseEndpoints(application, endpoints)]
    }),
  )
}

/** Options of a Grafana custom variable, encoded twice: the template holds the JSON inside a JSON string. */
const applicationsToken = (applications: Brand['applications']): string => {
  const options = Object.entries(applications).map(([application, endpoints]) => {
    return {
      text: application,
      value: application,
      endpoints: Object.entries(endpoints)
        .map(([path, lambda]) => {
          return `${path} : ${lambda}`
        })
        .join(','),
    }
  })

  return JSON.stringify(JSON.stringify(options)).slice(1, -1)
}

export const parseBrand = (json: string): Brand => {
  const { brand, brandTitle, applications } = JSON.parse(json) as Partial<Record<keyof Brand, unknown>>

  if (typeof brand !== 'string' || !/^[a-z][a-z0-9-]*$/u.test(brand)) {
    throw new Error('"brand" must be a lower-case id such as "hulyo"')
  }

  if (typeof brandTitle !== 'string' || brandTitle.trim() === '') {
    throw new Error('"brandTitle" must be a non-empty name such as "Hulyo"')
  }

  return { brand, brandTitle, applications: parseApplications(applications) }
}

export const renderDashboard = (template: string, { brand, brandTitle, applications }: Brand): string => {
  const rendered = template
    .replaceAll(BRAND_TITLE_TOKEN, brandTitle)
    .replaceAll(BRAND_TOKEN, brand)
    .replaceAll(APPLICATIONS_TOKEN, () => {
      return applicationsToken(applications)
    })

  const leftover = LEFTOVER_TOKEN.exec(rendered)

  if (leftover) {
    throw new Error(`unknown token ${leftover[0]}`)
  }

  return rendered
}

/** Files whose content on disk differs from the rendered template; a missing file has `undefined`. */
export const findDrift = (
  rendered: readonly RenderedFile[],
  readExisting: (file: string) => string | undefined,
): string[] => {
  return rendered
    .filter(({ file, content }) => {
      return readExisting(file) !== content
    })
    .map(({ file }) => {
      return file
    })
}

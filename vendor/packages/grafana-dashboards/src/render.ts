export interface Brand {
  /** Lower-case id used in data source uids, tags and workgroup names: `hulyo`. */
  brand: string
  /** Capitalised name used in titles and the CloudWatch namespace prefix: `Hulyo`. */
  brandTitle: string
}

export interface RenderedFile {
  file: string
  content: string
}

const BRAND_TOKEN = '__BRAND__'
const BRAND_TITLE_TOKEN = '__BRAND_TITLE__'
const LEFTOVER_TOKEN = /__BRAND\w*/u

export const parseBrand = (json: string): Brand => {
  const { brand, brandTitle } = JSON.parse(json) as Partial<Brand>

  if (typeof brand !== 'string' || !/^[a-z][a-z0-9-]*$/u.test(brand)) {
    throw new Error('"brand" must be a lower-case id such as "hulyo"')
  }

  if (typeof brandTitle !== 'string' || brandTitle.trim() === '') {
    throw new Error('"brandTitle" must be a non-empty name such as "Hulyo"')
  }

  return { brand, brandTitle }
}

export const renderDashboard = (template: string, { brand, brandTitle }: Brand): string => {
  const rendered = template.replaceAll(BRAND_TITLE_TOKEN, brandTitle).replaceAll(BRAND_TOKEN, brand)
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

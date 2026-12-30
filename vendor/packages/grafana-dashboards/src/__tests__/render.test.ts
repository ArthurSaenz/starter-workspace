import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { findDrift, parseBrand, renderDashboard } from '../render.ts'

const applications = {
  client: {
    '/api/v1/order': 'backend-prod-newOrder',
    '/api/v1/order/{orderId}/status': 'backend-prod-getOrderStatus',
  },
  search: { '/api/v1/flights/startsearch': 'search-prod-startSearch' },
}

const hulyo = { brand: 'hulyo', brandTitle: 'Hulyo', applications }

const withApplications = (value: unknown): string => {
  return JSON.stringify({ ...hulyo, applications: value })
}

describe('parseBrand', () => {
  it('reads the names and the endpoint list', () => {
    expect(parseBrand(JSON.stringify(hulyo))).toEqual(hulyo)
  })

  it.each([
    ['{"brand":"Hulyo","brandTitle":"Hulyo"}', '"brand"'],
    ['{"brandTitle":"Hulyo"}', '"brand"'],
    ['{"brand":"hulyo","brandTitle":" "}', '"brandTitle"'],
    ['{"brand":"hulyo"}', '"brandTitle"'],
  ])('rejects %s', (json, field) => {
    expect(() => {
      return parseBrand(json)
    }).toThrow(field)
  })

  it.each([
    ['no applications', undefined, '"applications"'],
    ['an empty list', {}, '"applications"'],
    ['an application with no endpoints', { client: {} }, '"applications.client"'],
    ['a bad application name', { 'my app': { '/api/v1/order': 'fn' } }, 'my app'],
    ['a path outside /api/v1', { client: { '/order': 'fn' } }, '"/order"'],
    ['a path with a comma', { client: { '/api/v1/a,b': 'fn' } }, '/api/v1/a,b'],
    ['a path with a quote', { client: { "/api/v1/a'b": 'fn' } }, "/api/v1/a'b"],
    ['a bad Lambda name', { client: { '/api/v1/order': 'fn:1' } }, '/api/v1/order'],
    ['a Lambda listed twice', { client: { '/api/v1/a': 'fn', '/api/v1/b': 'fn' } }, '"fn" is listed twice'],
  ])('rejects %s', (_case, value, message) => {
    expect(() => {
      return parseBrand(withApplications(value))
    }).toThrow(message)
  })
})

describe('renderDashboard', () => {
  it('replaces each token with its own form', () => {
    expect(renderDashboard('__BRAND__-athena-cdn __BRAND_TITLE__Observability/Extension', hulyo)).toBe(
      'hulyo-athena-cdn HulyoObservability/Extension',
    )
  })

  it('renders the endpoint list as options inside a JSON string', () => {
    const { query } = JSON.parse(renderDashboard('{"query":"__APPLICATIONS__"}', hulyo)) as { query: string }

    expect(JSON.parse(query)).toEqual([
      {
        text: 'client',
        value: 'client',
        endpoints: '/api/v1/order : backend-prod-newOrder,/api/v1/order/{orderId}/status : backend-prod-getOrderStatus',
      },
      { text: 'search', value: 'search', endpoints: '/api/v1/flights/startsearch : search-prod-startSearch' },
    ])
  })

  it.each(['__BRAND_NAME__', '__APPLICATIONS_X__'])('rejects the unknown token %s', (token) => {
    expect(() => {
      return renderDashboard(token, hulyo)
    }).toThrow(token)
  })
})

describe('findDrift', () => {
  const rendered = [
    { file: 'same.json', content: 'a' },
    { file: 'edited.json', content: 'b' },
    { file: 'missing.json', content: 'c' },
  ]

  it('names edited and missing files only', () => {
    const disk: Record<string, string> = { 'same.json': 'a', 'edited.json': 'hand edit' }

    expect(
      findDrift(rendered, (file) => {
        return disk[file]
      }),
    ).toEqual(['edited.json', 'missing.json'])
  })
})

interface Variable {
  name: string
  includeAll?: boolean
  valuesFormat?: string
  query?: string
}

interface Dashboard {
  templating: { list: Variable[] }
  panels: { title: string; targets?: { rawSQL?: string }[]; transformations?: { id: string }[] }[]
}

describe('templates', () => {
  const dir = join(import.meta.dirname, '..', '..', 'dashboards')

  const templates = readdirSync(dir).filter((file) => {
    return file.endsWith('.json')
  })

  it.each(templates)('%s holds no brand name and marks itself as shared', (file) => {
    const template = readFileSync(join(dir, file), 'utf8')

    expect(template).not.toMatch(/hulyo|travelist/iu)

    const dashboard = JSON.parse(renderDashboard(template, hulyo)) as {
      description: string
      tags: string[]
      uid: string
    }

    expect(dashboard.tags).toContain('hulyo')
    expect(`${dashboard.uid}.json`).toBe(file)
    expect(dashboard.uid).toMatch(/^9\d-/u)
    expect(dashboard.tags).toContain('shared')
    expect(dashboard.description).toMatch(/^Shared dashboard, generated from vendor\/packages\/grafana-dashboards/u)
  })

  // Grafana inserts the All value raw, whatever the format, so a formatted variable must never be All.
  it.each(templates)('%s formats only variables that cannot be All', (file) => {
    const { templating, panels } = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Dashboard

    const neverAll = templating.list
      .filter((variable) => {
        return variable.includeAll === false
      })
      .map(({ name }) => {
        return name
      })

    const formatted = panels
      .flatMap(({ targets = [] }) => {
        return targets
      })
      .flatMap(({ rawSQL = '' }) => {
        return [...rawSQL.matchAll(/\$\{(?!__)(\w+):\w+\}/gu)]
      })
      .map(([, name]) => {
        return name
      })

    expect(neverAll).toEqual(expect.arrayContaining(formatted))
  })

  it('92-endpoints.json reads the endpoint list from the application', () => {
    const { templating } = JSON.parse(readFileSync(join(dir, '92-endpoints.json'), 'utf8')) as Dashboard

    // Grafana does not interpolate the query of a variable in JSON format.
    expect(templating.list).toContainEqual(
      expect.objectContaining({
        name: 'endpoint',
        valuesFormat: 'csv',
        query: ['$', '{application.endpoints}'].join(''),
      }),
    )
  })

  it('92-endpoints.json counts CORS preflight requests in one panel only', () => {
    const { panels } = JSON.parse(readFileSync(join(dir, '92-endpoints.json'), 'utf8')) as Dashboard

    const withPreflight = panels
      .filter(({ targets = [] }) => {
        return targets.some(({ rawSQL }) => {
          return rawSQL !== undefined && !rawSQL.includes("cs_method <> 'OPTIONS'")
        })
      })
      .map(({ title }) => {
        return title
      })

    // The function never sees a preflight, so counting it makes the edge and Lambda numbers disagree.
    expect(withPreflight).toEqual(['Methods and status codes'])
  })

  it('92-endpoints.json copies the values before it filters percentiles', () => {
    const { panels } = JSON.parse(readFileSync(join(dir, '92-endpoints.json'), 'utf8')) as Dashboard

    const chains = panels
      .filter(({ transformations }) => {
        return transformations
      })
      .map(({ transformations = [] }) => {
        return transformations.map(({ id }) => {
          return id
        })
      })

    // Without the copy, Grafana 13.2.8 draws a line that was hidden and chosen again as empty until a refresh.
    expect(chains).toEqual([
      ['convertFieldType', 'filterFieldsByName'],
      ['convertFieldType', 'filterFieldsByName'],
    ])
  })
})

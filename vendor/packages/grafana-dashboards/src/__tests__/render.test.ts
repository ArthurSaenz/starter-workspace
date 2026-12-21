import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { findDrift, parseBrand, renderDashboard } from '../render.ts'

const hulyo = { brand: 'hulyo', brandTitle: 'Hulyo' }

describe('parseBrand', () => {
  it('reads both names', () => {
    expect(parseBrand('{"brand":"hulyo","brandTitle":"Hulyo"}')).toEqual(hulyo)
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
})

describe('renderDashboard', () => {
  it('replaces each token with its own form', () => {
    expect(renderDashboard('__BRAND__-athena-cdn __BRAND_TITLE__Observability/Extension', hulyo)).toBe(
      'hulyo-athena-cdn HulyoObservability/Extension',
    )
  })

  it('rejects a token it does not know', () => {
    expect(() => {
      return renderDashboard('__BRAND_NAME__', hulyo)
    }).toThrow('__BRAND_NAME__')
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
})

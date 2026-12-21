#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

import { findDrift, parseBrand, renderDashboard } from './render.ts'

const CONFIG_FILE = 'shared-dashboards.json'
const templatesDir = join(import.meta.dirname, '..', 'dashboards')

const main = (argv: readonly string[]): number => {
  const check = argv.includes('--check')

  const grafanaDir =
    argv.find((arg) => {
      return !arg.startsWith('--')
    }) ?? join(process.cwd(), 'devops', 'grafana')

  const outDir = join(grafanaDir, 'dashboards')

  const brand = parseBrand(readFileSync(join(grafanaDir, CONFIG_FILE), 'utf8'))

  const rendered = readdirSync(templatesDir)
    .filter((file) => {
      return file.endsWith('.json')
    })
    .map((file) => {
      return { file, content: renderDashboard(readFileSync(join(templatesDir, file), 'utf8'), brand) }
    })

  const drift = findDrift(rendered, (file) => {
    const path = join(outDir, file)

    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  })

  if (check) {
    for (const file of drift) {
      console.error(`${join(outDir, file)} differs from its template in @wl/grafana-dashboards`)
    }

    if (drift.length > 0) {
      console.error('Shared dashboards are generated: edit the template, then run the render without --check.')

      return 1
    }

    process.stdout.write(`grafana-dashboards: ${rendered.length} shared dashboard(s) in sync\n`)

    return 0
  }

  for (const { file, content } of rendered.filter((entry) => {
    return drift.includes(entry.file)
  })) {
    writeFileSync(join(outDir, file), content)
    process.stdout.write(`wrote ${join(outDir, file)}\n`)
  }

  process.stdout.write(`grafana-dashboards: ${rendered.length} shared dashboard(s), ${drift.length} updated\n`)

  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`grafana-dashboards: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
}

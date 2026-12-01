#!/usr/bin/env node

// Prints a Markdown table of the coverage of each package, read from the
// coverage/coverage-summary.json that `test:cov` writes. Used by the Coverage workflow.

const { existsSync, readdirSync, readFileSync } = require('fs')
const { join } = require('path')

const PACKAGES_DIR = join(__dirname, '..', 'packages')
const METRICS = ['lines', 'statements', 'functions', 'branches']

const rows = readdirSync(PACKAGES_DIR)
  .sort()
  .map(name => ({ name, file: join(PACKAGES_DIR, name, 'coverage', 'coverage-summary.json') }))
  .filter(({ file }) => existsSync(file))
  .map(({ name, file }) => ({ name, total: JSON.parse(readFileSync(file, 'utf8')).total }))

const cell = metric => `${metric.pct}% (${metric.covered}/${metric.total})`

console.log('## Unit test coverage\n')

if (rows.length < 1) {
  console.log('No coverage report was found.')
  process.exit(0)
}

console.log(`| Package | ${METRICS.map(m => m[0].toUpperCase() + m.slice(1)).join(' | ')} |`)
console.log(`| --- | ${METRICS.map(() => '---:').join(' | ')} |`)

for (const { name, total } of rows) {
  console.log(`| ${name} | ${METRICS.map(m => cell(total[m])).join(' | ')} |`)
}

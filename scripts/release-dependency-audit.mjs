// Declared production licenses, not a substitute for legal review or notices.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
const npm = process.argv[2]
if (!npm) throw new Error('Pass the absolute npm-cli.js path')
const result = spawnSync(process.execPath, [npm, 'ls', '--parseable', '--omit=dev', '--all'], { encoding: 'utf8', cwd: process.cwd() })
const rows = []
for (const path of new Set(result.stdout.split(/\r?\n/).filter(Boolean))) {
  if (path === process.cwd()) continue
  try {
    const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? 'UNKNOWN'
    rows.push({ name: pkg.name, version: pkg.version, license,
      review: /AGPL|(?<!L)GPL|SSPL|UNKNOWN|SEE LICENSE/i.test(license) })
  } catch { rows.push({ name: path.slice(process.cwd().length), license: 'UNKNOWN', review: true }) }
}
const pythonIndex = process.argv.indexOf('--python-site-packages')
const pythonPackages = []
if (pythonIndex >= 0) {
  const site = process.argv[pythonIndex + 1]
  for (const dir of readdirSync(site).filter(name => name.endsWith('.dist-info'))) {
    const metadata = readFileSync(join(site, dir, 'METADATA'), 'utf8')
    const field = key => new RegExp(`^${key}: (.+)$`, 'm').exec(metadata)?.[1]
    const license = field('License-Expression') ?? field('License') ??
      metadata.split(/\r?\n/).find(line => line.startsWith('Classifier: License ::'))?.slice(12) ?? 'UNKNOWN'
    pythonPackages.push({ name: field('Name'), version: field('Version'), license: license.slice(0, 500),
      review: /AGPL|(?<!L)GPL|SSPL|UNKNOWN|SEE LICENSE/i.test(license) })
  }
}
const report = { date: new Date().toISOString().slice(0, 10), scope: 'Declared production npm and optional bundled Python licenses', dependencyTreeExit: result.status,
  packages: rows.sort((a, b) => a.name.localeCompare(b.name)), manualReview: rows.filter(row => row.review),
  pythonPackages, pythonReview: pythonPackages.filter(row => row.review),
  caveats: ['License notices and bundled binary/assets require separate inspection.', 'Declared license metadata alone does not close legal/distribution review.'] }
writeFileSync(resolve('tmp/release-dependency-audit.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify({ packages: rows.length, pythonPackages: pythonPackages.length, dependencyTreeExit: result.status,
  manualReview: report.manualReview, pythonReview: report.pythonReview }, null, 2))

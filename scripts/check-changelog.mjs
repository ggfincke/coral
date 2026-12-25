// scripts/check-changelog.mjs
// validate changelog release gates

import { existsSync, readFileSync } from 'node:fs'

const changelogPath = 'CHANGELOG.md'
const packagePath = 'package.json'
const packageLockPath = 'package-lock.json'
const errors = []

const HEADING_PATTERN = /^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?$/

function readJson(path)
{
  return JSON.parse(readFileSync(path, 'utf8'))
}

function isValidIsoDate(value)
{
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

const pkg = readJson(packagePath)
const changelog = readFileSync(changelogPath, 'utf8')
const rawHeadings = [...changelog.matchAll(/^## ([^\r\n]*)$/gm)].map(
  (match) => ({
    index: match.index ?? 0,
    line: match[0],
  })
)

const headings = []
for (const raw of rawHeadings)
{
  const match = HEADING_PATTERN.exec(raw.line)
  if (!match)
  {
    errors.push(`Malformed changelog heading: "${raw.line}".`)
    continue
  }
  headings.push({
    date: match[2],
    index: raw.index,
    title: match[1],
  })
}

if (!changelog.startsWith('# Changelog\n'))
{
  errors.push('CHANGELOG.md must start with "# Changelog".')
}

if (headings.length === 0)
{
  errors.push('CHANGELOG.md must contain release headings.')
}

if (rawHeadings[0]?.line !== '## [Unreleased]')
{
  errors.push('CHANGELOG.md must keep "## [Unreleased]" as the first entry.')
}

const duplicateHeadings = headings
  .map((heading) => heading.title)
  .filter((title, index, titles) => titles.indexOf(title) !== index)

if (duplicateHeadings.length > 0)
{
  errors.push(`Duplicate changelog headings: ${duplicateHeadings.join(', ')}.`)
}

for (const heading of headings)
{
  if (heading.title === 'Unreleased') continue
  if (!heading.date)
  {
    errors.push(`Changelog entry ${heading.title} must include a date.`)
  }
  else if (!isValidIsoDate(heading.date))
  {
    errors.push(
      `Changelog entry ${heading.title} has an invalid date: ${heading.date}.`
    )
  }
}

const versionHeading = headings.find((heading) => heading.title === pkg.version)

if (!versionHeading || !versionHeading.date)
{
  errors.push(`Missing changelog entry for package version ${pkg.version}.`)
}

const firstDatedHeading = headings.find(
  (heading) => heading.title !== 'Unreleased' && heading.date
)

if (firstDatedHeading && firstDatedHeading.title !== pkg.version)
{
  errors.push(
    `Changelog entry ${pkg.version} must be the first dated entry (found ${firstDatedHeading.title}).`
  )
}

if (/https:\/\/github\.com\/user\/coral\b/.test(changelog))
{
  errors.push(
    'CHANGELOG.md must not contain placeholder github.com/user/coral URLs.'
  )
}

// stop at any `## ` heading so a malformed next heading cannot hide an empty release
const nextHeading = rawHeadings.find(
  (heading) =>
    heading.index > (versionHeading?.index ?? Number.MAX_SAFE_INTEGER)
)

if (versionHeading)
{
  const versionBody = changelog.slice(
    versionHeading.index,
    nextHeading?.index ?? changelog.length
  )

  const firstCategory = /^### /m.exec(versionBody)
  if (!firstCategory)
  {
    errors.push(
      `Changelog entry ${pkg.version} must include category headings.`
    )
  }
  else if (!/^- \S/m.test(versionBody.slice(firstCategory.index)))
  {
    errors.push(
      `Changelog entry ${pkg.version} must include at least one list item.`
    )
  }
}

if (existsSync(packageLockPath))
{
  const lock = readJson(packageLockPath)

  if (lock.version && lock.version !== pkg.version)
  {
    errors.push(
      `package-lock.json version ${lock.version} must match package.json ${pkg.version}.`
    )
  }

  if (lock.packages?.['']?.version !== pkg.version)
  {
    errors.push(
      `package-lock root version ${lock.packages?.['']?.version} must match package.json ${pkg.version}.`
    )
  }
}

if (errors.length > 0)
{
  console.error('\nChangelog check failed:\n')
  for (const error of errors)
  {
    console.error(`- ${error}`)
  }
  console.error('')
  process.exit(1)
}

console.log(`Changelog entry found for v${pkg.version}`)

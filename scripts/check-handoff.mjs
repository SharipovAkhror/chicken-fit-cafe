import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const repo = 'SharipovAkhror/chicken-fit-cafe'
const root = new URL('../', import.meta.url)
const verification = new URL('docs/verification.md', root)
const content = readFileSync(verification, 'utf8')
const issues = new Set()
const failures = []
const allowedStatuses = new Set(['Открыто', 'Частично проверено', 'Подтверждено'])
const table = content.split(/^## /m).find((section) => section.startsWith('Сверка требований\n') || section.startsWith('Сверка требований\r\n'))
const rows = table?.split(/\r?\n/).filter((line) => line.startsWith('|')).slice(2) ?? []

for (const line of rows) {
  const columns = line.trimEnd().slice(1, -1).split('|').map((part) => part.trim())
  const [issue, requirement, status, evidence, remaining] = columns
  const number = issue?.match(/^\[#(\d+)\]/)?.[1]
  const issueLink = `[#${number}](https://github.com/${repo}/issues/${number})`
  if (columns.length !== 5 || !number || issue !== issueLink || !requirement || !allowedStatuses.has(status) || !evidence?.includes('](') || !remaining) {
    failures.push(`Invalid requirement row: ${line}`)
    continue
  }
  if (issues.has(number)) failures.push(`Repeated requirement issue: #${number}`)
  issues.add(number)
}
if (issues.size === 0) failures.push('No requirement issues found in docs/verification.md')

const handoffFiles = [
  'AGENTS.md', 'README.md', 'docs/acceptance.md', 'docs/status.md', 'docs/repository-review.md', 'docs/verification.md',
  'docs/current.md', 'docs/review-current.md', 'docs/review-standard.md', 'docs/review-preview.md',
  'docs/operator-onboarding.md', 'docs/coffee-cost.md', 'docs/workflow.md', 'docs/integrity-plan.md',
  'docs/resource-audit.md', 'docs/sales-day-hotfix.md', 'docs/field-acceptance.md', 'docs/owner-feedback.md',
]
for (const file of handoffFiles) {
  const document = new URL(file, root)
  for (const [, link] of readFileSync(document, 'utf8').matchAll(/\]\(([^\s)]+)\)/g)) {
    if (/^(https?:|mailto:|#)/.test(link)) continue
    const target = new URL(link, document)
    if (!target.href.startsWith(root.href) || !existsSync(fileURLToPath(target))) {
      failures.push(`${file}: missing repository path ${link}`)
    }
  }
}

if (process.argv.includes('--github') && failures.length === 0) {
  const runs = new Set(Array.from(content.matchAll(/\/actions\/runs\/(\d+)\b/g), (match) => match[1]))
  for (const issue of issues) {
    try {
      const foundIssue = execFileSync('gh', ['api', `repos/${repo}/issues/${issue}`, '--jq', '.number'], { encoding: 'utf8', timeout: 15_000 }).trim()
      if (foundIssue !== issue) failures.push(`Unexpected result for GitHub Issue #${issue}`)
    } catch {
      failures.push(`Unable to verify GitHub Issue #${issue}`)
    }
  }
  for (const run of runs) {
    try {
      const conclusion = execFileSync('gh', ['run', 'view', run, '--repo', repo, '--json', 'conclusion', '--jq', '.conclusion'], { encoding: 'utf8', timeout: 15_000 }).trim()
      if (conclusion !== 'success') failures.push(`GitHub Actions run ${run}: ${conclusion || 'not complete'}`)
    } catch {
      failures.push(`Unable to verify GitHub Actions run ${run}`)
    }
  }
}

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exitCode = 1
} else {
  const references = process.argv.includes('--github') ? 'local and GitHub references' : 'local references'
  console.log(`Handoff verified: ${issues.size} requirement rows and ${references}.`)
}

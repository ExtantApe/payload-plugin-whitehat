import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

describe('the docs match the code', () => {
  it('the README gives the number of checklist checks that are automated', () => {
    const automated = read('CHECKLIST.md')
      .split('\n')
      .filter((line) => line.startsWith('|') && line.split('|').at(-2)!.trim().startsWith('automated')).length
    const bullet = read('README.md')
      .split('\n')
      .find((line) => line.includes('**Checklist checks:**'))!
    expect(automated).toBeGreaterThan(0)
    expect(bullet).toContain(`${automated} are automated`)
  })

  it('every example of a write check in docs/review-checks.md passes allowWrites', () => {
    // The odd-numbered pieces between fence lines are the code blocks.
    const code = read('docs/review-checks.md')
      .split(/^```.*$/m)
      .filter((_, i) => i % 2 === 1)
      .join('\n')
    const count = (pattern: RegExp) => (code.match(pattern) ?? []).length
    const calls = count(/\brun(ServerBackDoor|NoChangeWrite|ExistenceAnswer|DuplicateCreateRules|DuplicateFieldCopy|UrlScheme)Check\(/g)
    expect(calls).toBeGreaterThan(0)
    expect(count(/allowWrites: true/g)).toBe(calls)
  })
})

/**
 * The gate every Whitehat function that writes goes through. Writes need an explicit yes from the caller, and inside
 * a site suite they also need the suite declared as one that writes. Anything unclear is a no.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** Set by runSuite for the duration of one suite. Undefined outside a suite (a plugin repo's own tests). */
export const suiteWrites = new AsyncLocalStorage<{ writes: boolean; suite: string }>()

/** Why writes are refused, or null when allowed. Only allowWrites === true allows, and a suite that didn't declare writes always refuses. */
export function writeRefusal(allowWrites: unknown): string | null {
  if (allowWrites !== true) return "This check writes, and allowWrites isn't true. Pass allowWrites: true only against a throwaway test database."
  const suite = suiteWrites.getStore()
  if (suite && suite.writes !== true) return `This check writes, and suite "${suite.suite}" isn't declared { run, writes: true } with allowWriteProbes: true.`
  return null
}

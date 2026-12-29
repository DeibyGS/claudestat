/**
 * node-version.ts — Which Node.js versions can run claudestat.
 *
 * Must not import anything that loads node:sqlite: it has to work on the versions it rejects.
 */

export const NODE_REQUIREMENT = '22.13 or later (23.4 or later on Node 23)'

/** node:sqlite works without a flag from 22.13 and 23.4 on; before that, loading it throws. */
export function supportsNodeSqlite(version: string = process.versions.node): boolean {
  const [major, minor] = version.split('.').map(Number)
  if (major === 22) return minor >= 13
  if (major === 23) return minor >= 4
  return major > 23
}

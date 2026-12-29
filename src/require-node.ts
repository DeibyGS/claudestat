/**
 * require-node.ts — Entry points import this first, so an old Node gets a clear
 * message instead of the "No such built-in module: node:sqlite" stack trace.
 */

import { NODE_REQUIREMENT, supportsNodeSqlite } from './node-version'

if (!supportsNodeSqlite()) {
  process.stderr.write(`claudestat needs Node.js ${NODE_REQUIREMENT}. You have ${process.versions.node}.\nInstall it from https://nodejs.org\n`)
  process.exit(1)
}

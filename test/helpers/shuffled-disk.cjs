const { promises } = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')

const SLOWEST_MS = 6

/** A number below 1 that looks random, but is always the same for the same text (FNV-1a). */
function fractionOf(text) {
  let hash = 2166136261
  for (let at = 0; at < text.length; at++) {
    hash = Math.imul(hash ^ text.charCodeAt(at), 16777619)
  }
  hash = Math.imul(hash ^ (hash >>> 15), 2246822507)
  return ((hash ^ (hash >>> 13)) >>> 0) / 2 ** 32
}

/**
 * A disk that answers in another order for every `seed`: each file and folder takes a time of its
 * own, and folders list what is in them in no order. Returns the function that puts it back.
 */
function shuffleDisk(seed) {
  const originals = {}
  for (const method of ['readdir', 'readFile', 'realpath', 'stat']) {
    const original = promises[method]
    originals[method] = original
    promises[method] = async (path, ...rest) => {
      const delay = fractionOf(`${seed} ${method} ${path}`) * SLOWEST_MS
      await new Promise((resolve) => setTimeout(resolve, delay))
      const answer = await original.call(promises, path, ...rest)
      if (method !== 'readdir') return answer
      const place = (entry) => fractionOf(`${seed} ${entry.name ?? entry}`)
      return answer.sort((a, b) => place(a) - place(b))
    }
  }
  // Also for who took a function by its name, as in `import { readdir } from 'node:fs/promises'`.
  syncBuiltinESMExports()
  return () => {
    Object.assign(promises, originals)
    syncBuiltinESMExports()
  }
}

module.exports = { fractionOf, shuffleDisk }

// `node --require` this file for a program of its own, as createCliProject() does.
if (process.env.TEST_DISK_ORDER) shuffleDisk(process.env.TEST_DISK_ORDER)

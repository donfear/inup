#!/usr/bin/env bash
# Install a published inup the way users do and require its native core to work:
# it is installed with inup, so the very first run must use it. Then install it
# without optional dependencies: the first run downloads and verifies the core,
# the next one must use it.
#
#   verify-native.sh <version> [npm|pnpm|bun]
set -euo pipefail
version="$1"
pm="${2:-npm}"
# What to install; a local tarball can stand in for the registry version when testing this script
# (pack it after scripts/publish-native.mjs has pinned the hashes and declared the packages).
spec="${INUP_INSTALL_SPEC:-inup@$version}"

work="$(mktemp -d)"
project() {
  mkdir "$work/$1"
  cd "$work/$1"
  printf '{"name":"verify-native","private":true,"dependencies":{"semver":"7.0.0"}}\n' > package.json
}

# verify <installed|downloaded>: which way the core has to come.
verify() {
  node - "$1" <<'JS'
const path = require('node:path')
const root = path.dirname(require.resolve('inup/package.json', { paths: [process.cwd()] }))
const core = require(path.join(root, 'dist/shared/registry/rust-core.js'))
const logger = require(path.join(root, 'dist/shared/debug-logger.js'))
logger.enableDebugLogging()
const expected = process.argv[2]

const fail = (message) => {
  console.error(message)
  const log = logger.getDebugLogPath()
  if (log) console.error(require('node:fs').readFileSync(log, 'utf8'))
  process.exit(1)
}

;(async () => {
  // As a scripted run starts: it never downloads.
  core.configureNativeCore({ enabled: true, download: false })
  const first = core.activeCore()
  if (expected === 'installed') {
    if (first !== 'native') fail('the first run did not use the native core installed with inup')
  } else {
    if (first !== 'js') fail('a native core was there before anything downloaded it')
    core.configureNativeCore({ enabled: true })
    core.activeCore()
    const download = core.nativeCoreDownload()
    if (!download) fail('the first opt-in run started no download')
    await download

    // A new process would re-resolve; reset this one to do the same.
    core.setRustCoreEnvironment(null)
    core.configureNativeCore({ enabled: true })
    if (core.activeCore() !== 'native') fail('the downloaded native core did not load')
  }
  if (!core.nativeTransport()) fail('the native core loaded without its transport')
  console.log(`native core ok on ${process.platform}-${process.arch} (${expected})`)
})()
JS

  # End to end through the CLI, which is a bundle of its own: its log has to say that it loaded
  # the core. In a temp folder of its own, as all runs of a day share one log.
  local logs="$work/$1-logs"
  mkdir "$logs"
  TMPDIR="$logs" TMP="$logs" TEMP="$logs" npx inup --debug --json -d . > report.json
  if ! grep 'native core loaded from' "$logs"/inup/*.log; then
    echo "the CLI did not use the native core ($1)"
    cat "$logs"/inup/*.log
    exit 1
  fi
  node -e "const r = require('./report.json'); if (!r.summary || r.summary.total < 1) process.exit(1); console.log('report', JSON.stringify(r.summary))"
}

project installed
case "$pm" in
  npm) npm install --no-audit --no-fund "$spec" ;;
  pnpm) npx -y pnpm@latest add "$spec" ;;
  bun) bun add "$spec" ;;
  *) echo "unknown package manager: $pm"; exit 2 ;;
esac

project downloaded
npm install --no-audit --no-fund --omit=optional "$spec"

# A cache nobody has used: no core may come from a previous run. env-paths reads
# these per platform.
cache="$work/cache-home"
mkdir -p "$cache"
export HOME="$cache" XDG_CACHE_HOME="$cache/.cache" LOCALAPPDATA="$cache/AppData/Local"

cd "$work/installed"
verify installed
cd "$work/downloaded"
verify downloaded

/**
 * Manifest compatibility nail: the build must declare which DSH hosts it
 * accepts, and the declaration must accept the host running the suite.
 *
 * DSH validates plugins without importing them: `engines.dsh` decides alone
 * (peerDependencies are then ignored), and prereleases participate in the
 * range. 3.4.2 was refused by 0.3.0-alpha.1 (incompatible-version) because its
 * peer ranges stopped at 0.2.x; this suite is the cheapest place to catch that
 * regression before the plugin is installed. The declaration is intentionally
 * `*`: the loader gate is a pure semver check with no API probing, so keeping a
 * narrow cap means an unannounced DSH release silently refuses to load the
 * plugin instead of letting it run and surface a runtime error. Fail at
 * runtime, not at the gate.
 *
 * The running host is read from DSH_INSTALL_DIR, which every shell of a
 * profile-launched DSH exports; outside DSH the shape checks still run.
 *
 * Run: node scripts/version-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

let failures = 0
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}

check('the manifest declares the DSH generations it supports', () => {
  assert.equal(typeof pkg.engines?.dsh, 'string', 'engines.dsh must be a string')
  assert.notEqual(pkg.engines.dsh.trim(), '', 'engines.dsh must not be empty')
})

// `semver` is not a dependency of this plugin; it comes from the running DSH
// installation, so these checks only run inside a DSH shell.
const installDir = process.env.DSH_INSTALL_DIR
let semver = null
if (typeof installDir === 'string' && installDir !== '') {
  try { semver = createRequire(path.join(installDir, 'package.json'))('semver') } catch { semver = null }
}

if (semver === null) {
  console.log('  skip version matching — semver is unavailable (not running inside DSH)')
} else {
  const range = pkg.engines.dsh
  const accepts = (version, candidate = range) => semver.satisfies(version, candidate, { includePrerelease: true })
  const hostVersion = JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8')).version

  check('the declaration parses as a semver range', () => {
    assert.notEqual(semver.validRange(range, { includePrerelease: true }), null)
  })
  check(`the declaration accepts the running DSH ${hostVersion}`, () => {
    assert.equal(accepts(hostVersion), true, `engines.dsh ${JSON.stringify(range)} rejects ${hostVersion}`)
  })
  check('every dsh peer range accepts the running host too', () => {
    for (const [name, peerRange] of Object.entries(pkg.peerDependencies ?? {})) {
      if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
      assert.equal(accepts(hostVersion, peerRange), true, `${name} ${JSON.stringify(peerRange)} rejects ${hostVersion}`)
    }
  })
  check('the tested 0.1-0.4 generations and future lines are accepted', () => {
    for (const version of [
      '0.1.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1',
      '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.0', '0.5.0-0', '0.9.9', '1.0.0',
    ]) {
      assert.equal(accepts(version), true, `${version} is refused`)
    }
  })
  check('peerDependencies declare a permissive range too', () => {
    for (const [name, peerRange] of Object.entries(pkg.peerDependencies ?? {})) {
      if (!name.startsWith('@deepseek-ai/')) continue
      assert.equal(accepts(hostVersion, peerRange), true, `${name} ${JSON.stringify(peerRange)} rejects ${hostVersion}`)
    }
  })
}

process.exitCode = failures === 0 ? 0 : 1

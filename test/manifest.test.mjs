import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'

import { TYPERT as hostManifest } from '../lib/typert.js'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const clientBundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

const EXPECTED_INVOCATIONS = [
  'dsh-sidechat#sidechat/getContext',
  'dsh-sidechat#sidechat/models',
  'dsh-sidechat#sidechat/start',
  'dsh-sidechat#sidechat/poll',
  'dsh-sidechat#sidechat/stop',
]

test('package declares DSH 0.4 compatibility and client wiring', () => {
  assert.equal(packageJson.version, '0.4.0')
  assert.equal(packageJson.engines?.dsh, '^0.4.0-rc.1')
  assert.equal(packageJson.dsh?.client?.platform, 'web')
  assert.deepEqual(packageJson.dsh?.client?.external, [])
  assert.equal(packageJson.exports?.['./client'], './lib/client.js')
  assert.equal(packageJson.exports?.['./typert'], './lib/typert.js')
  for (const name of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/dsh-typert-registry']) {
    assert.equal(packageJson.peerDependencies?.[name], '^0.4.0-rc.1', `${name} peer range`)
  }
})

test('host Typert manifest passes the DSH 0.4 loader contract', () => {
  const validated = validateTypertManifest('dsh-sidechat', hostManifest)
  assert.equal(validated.face, 'host')
  assert.equal(validated.package, 'dsh-sidechat')
  assert.equal(validated.schemas.length, 9)
  assert.deepEqual(validated.invocations.map(invocation => invocation.id), EXPECTED_INVOCATIONS)
  for (const schema of validated.schemas) {
    assert.equal(typeof schema.create, 'function', `${schema.name}.create`)
  }
  for (const invocation of validated.invocations) {
    assert.equal(typeof invocation.result.create, 'function', `${invocation.id} result codec`)
    for (const parameter of invocation.parameters) {
      assert.equal(parameter.codec?.mode, 'strict', `${invocation.id} strict input codec`)
      assert.equal(typeof parameter.codec.create, 'function', `${invocation.id} input create`)
    }
  }
})

test('client bundle carries the 0.4 Remote namespace key and version marker', () => {
  assert.match(clientBundle, /window\.__ModuleLoader__\.load/)
  assert.match(clientBundle, /remote:sidechat/)
  assert.doesNotMatch(clientBundle, /remote\.sidechat/)
  assert.match(clientBundle, /0\.4\.0/)
})

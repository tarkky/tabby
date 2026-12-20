import test from 'node:test'
import assert from 'node:assert/strict'
import {
    contentHash,
    isManifestWriter,
    mayRepublishTornPack,
    packHashesMatch,
    serializeSyncBody,
    syncBodyCompleteness,
} from '../src/cloudDriveSync/syncState'

test('packHashesMatch is true only when state SHA-256 equals the manifest hash', () => {
    const yaml = 'profiles: []\n'
    const hash = contentHash(yaml)
    assert.equal(packHashesMatch(yaml, hash), true)
    assert.equal(packHashesMatch(yaml, 'sha256:deadbeef'), false)
    assert.equal(packHashesMatch('other\n', hash), false)
})

test('isManifestWriter is true only for the device that wrote the manifest', () => {
    assert.equal(isManifestWriter('device-a', 'device-a'), true)
    assert.equal(isManifestWriter('device-a', 'device-b'), false)
    assert.equal(isManifestWriter(undefined, 'device-a'), false)
    assert.equal(isManifestWriter('device-a', ''), false)
})

const liveFull = {
    profiles: [
        { id: 'p1', type: 'ssh', name: 'a' },
        { id: 'p2', type: 'ssh', name: 'b' },
    ],
    groups: [],
    vault: { contents: 'x'.repeat(40) },
}

test('empty or locked-style local store cannot republish a torn pack', () => {
    const liveYaml = serializeSyncBody(liveFull)
    assert.equal(mayRepublishTornPack({ encrypted: true, vault: { contents: '' } }, liveYaml, true), false)
    assert.equal(mayRepublishTornPack({ profiles: [] }, liveYaml, false), false)
})

test('thinner local vault/config waits even if this computer wrote the torn manifest', () => {
    const liveYaml = serializeSyncBody(liveFull)
    const thinner = {
        profiles: [{ id: 'p1', type: 'ssh', name: 'a' }],
        vault: { contents: 'x'.repeat(40) },
    }
    assert.equal(mayRepublishTornPack(thinner, liveYaml, true), false)
    assert.equal(mayRepublishTornPack(thinner, liveYaml, false), false)
})

test('previous writer waits when local completeness only matches the live state', () => {
    const liveYaml = serializeSyncBody(liveFull)
    assert.equal(mayRepublishTornPack(liveFull, liveYaml, true), false)
})

test('non-writer with equally complete local config may republish a torn pack', () => {
    const liveYaml = serializeSyncBody(liveFull)
    assert.equal(mayRepublishTornPack(liveFull, liveYaml, false), true)
})

test('strictly fuller local config may republish even if this computer wrote the torn manifest', () => {
    const liveYaml = serializeSyncBody(liveFull)
    const fuller = {
        ...liveFull,
        vault: { contents: 'x'.repeat(80) },
    }
    assert.equal(syncBodyCompleteness(fuller).vaultContentsLen > syncBodyCompleteness(liveFull).vaultContentsLen, true)
    assert.equal(mayRepublishTornPack(fuller, liveYaml, true), true)
    assert.equal(mayRepublishTornPack(fuller, liveYaml, false), true)
})

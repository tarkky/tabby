import test from 'node:test'
import assert from 'node:assert/strict'
import { contentHash, isManifestWriter, packHashesMatch } from '../src/cloudDriveSync/syncState'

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

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSyncBody, serializeSyncBody, contentHash } from '../src/cloudDriveSync/syncState'

/**
 * Encrypted vault config shape after ConfigService.getPlainStore() —
 * decrypted fields live alongside vault blob + encrypted: true.
 */
test('buildSyncBody keeps encrypted vault blob and drops local-only keys', () => {
    const plain = {
        version: 1,
        encrypted: true,
        vault: { contents: 'base64blob==', iv: 'iv', salt: 'salt', keyIterationCount: 100000 },
        profiles: [{ id: 'p1', type: 'ssh', name: 'box', options: { host: '1.2.3.4' } }],
        appearance: { colorScheme: 'dark' },
        hotkeys: { 'ctrl-w': ['Ctrl-W'] },
        cloudDriveSync: { enabled: true, folderPath: '/tmp/sync' },
        configSync: { host: 'x' },
    }
    const body = buildSyncBody(plain)
    assert.equal(body.encrypted, true)
    assert.ok(body.vault)
    assert.equal(body.profiles.length, 1)
    assert.equal('cloudDriveSync' in body, false)
    assert.equal('appearance' in body, false)
    assert.equal('configSync' in body, false)

    const yaml = serializeSyncBody(body)
    assert.match(yaml, /encrypted: true/)
    assert.match(yaml, /vault:/)
    assert.match(contentHash(yaml), /^sha256:[0-9a-f]{64}$/)
})

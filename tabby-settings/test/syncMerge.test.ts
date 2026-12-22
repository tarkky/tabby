import test from 'node:test'
import assert from 'node:assert/strict'
import {
    applyConflictChoices,
    applyMergedBodyPreservingLocal,
    conflictListText,
    describeAlignmentDiff,
    emptyFolderDecision,
    firstAlignNeedsAsk,
    folderChangedSince,
    folderPackAlreadyHasBody,
    formatAlignmentDiff,
    isConflictCopyName,
    mayWriteWhileConflictPending,
    mergeAllowedForPack,
    mergeNeedsUnlock,
    mergeSyncBodies,
    secretListsEqual,
    shouldPublishMergedBody,
    syncBodyLooksComplete,
    syncPackContainsSecretText,
    tornRewriteClaimAllowed,
    vaultCiphertextForMergedSecrets,
} from '../src/cloudDriveSync/syncMerge'
import { buildSyncBody, contentHash, mayRepublishTornPack, packHashesMatch, serializeSyncBody } from '../src/cloudDriveSync/syncState'

function profile (id: string, name: string, host: string, extra: Record<string, unknown> = {}) {
    return { id, type: 'ssh', name, options: { host, user: 'u', port: 22 }, ...extra }
}

function body (profiles: any[], groups: any[] = [], extra: Record<string, unknown> = {}) {
    return { version: 1, profiles, groups, ...extra }
}

function password (host: string, value: string) {
    return { type: 'ssh:password', key: { user: 'u', host, port: 22 }, value }
}

const ancestor = body([
    profile('10', 'Item 10', '10.0.0.10'),
    profile('11', 'Item 11', '10.0.0.11'),
    profile('12', 'Item 12', '10.0.0.12'),
])

test('7.1.1 one side edits a connection', () => {
    const local = body([profile('10', 'Item 10', '10.0.0.99'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local, remote: ancestor })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.99')
})

test('7.1.2 one side adds a connection', () => {
    const remote = body([...ancestor.profiles, profile('19', 'Item 19', '10.0.0.19')])
    const result = mergeSyncBodies({ ancestor, local: ancestor, remote })
    assert.equal(result.conflicts.length, 0)
    assert.ok(result.body.profiles.some((p: any) => p.id === '19'))
})

test('7.1.3 item 10 edit and item 19 add both survive', () => {
    const local = body([profile('10', 'Item 10', '10.0.0.99'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const remote = body([...ancestor.profiles, profile('19', 'Item 19', '10.0.0.19')])
    const result = mergeSyncBodies({
        ancestor,
        local,
        remote,
        ancestorSecrets: [password('10.0.0.10', 'old')],
        localSecrets: [password('10.0.0.99', 'new-10')],
        remoteSecrets: [password('10.0.0.10', 'old'), password('10.0.0.19', 'pw-19')],
    })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.99')
    assert.ok(result.body.profiles.some((p: any) => p.id === '19'))
    assert.ok(result.secrets?.some(secret => secret.value === 'new-10'))
    assert.ok(result.secrets?.some(secret => secret.value === 'pw-19'))
})

test('7.1.4 both sides add different connections', () => {
    const local = body([...ancestor.profiles, profile('19', 'Item 19', '10.0.0.19')])
    const remote = body([...ancestor.profiles, profile('20', 'Item 20', '10.0.0.20')])
    const result = mergeSyncBodies({ ancestor, local, remote })
    assert.equal(result.conflicts.length, 0)
    assert.ok(result.body.profiles.some((p: any) => p.id === '19'))
    assert.ok(result.body.profiles.some((p: any) => p.id === '20'))
})

test('7.1.5 both sides add the same id with the same content', () => {
    const added = profile('19', 'Item 19', '10.0.0.19')
    const result = mergeSyncBodies({
        ancestor,
        local: body([...ancestor.profiles, added]),
        remote: body([...ancestor.profiles, added]),
    })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.filter((p: any) => p.id === '19').length, 1)
})

test('7.1.6 both sides add the same id with different content', () => {
    const result = mergeSyncBodies({
        ancestor,
        local: body([...ancestor.profiles, profile('19', 'Local 19', '10.0.0.19')]),
        remote: body([...ancestor.profiles, profile('19', 'Remote 19', '10.0.0.19')]),
    })
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0].id, 'profile:19')
})

test('7.1.7 one side deletes and the other did not change it', () => {
    const local = body(ancestor.profiles.filter(p => p.id !== '10'))
    const result = mergeSyncBodies({ ancestor, local, remote: ancestor })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.some((p: any) => p.id === '10'), false)
    assert.ok(result.body.syncTombstones.some((stone: any) => stone.id === '10'))
})

test('7.1.8 one side deletes and the other edits', () => {
    const local = body(ancestor.profiles.filter(p => p.id !== '10'))
    const remote = body([profile('10', 'Item 10', '10.0.0.77'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local, remote })
    assert.equal(result.conflicts.length, 1)
    assert.match(result.conflicts[0].label, /deleted/)
})

test('7.1.9 one side renames and the other does not change it', () => {
    const local = body([profile('10', 'Office', '10.0.0.10'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local, remote: ancestor })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.find((p: any) => p.id === '10').name, 'Office')
})

test('7.1.10 both sides rename differently', () => {
    const local = body([profile('10', 'Office', '10.0.0.10'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const remote = body([profile('10', 'Home', '10.0.0.10'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local, remote })
    assert.equal(result.conflicts.length, 1)
})

test('7.1.11 one side renames and the other changes the host', () => {
    const local = body([profile('10', 'Office', '10.0.0.10'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const remote = body([profile('10', 'Item 10', '10.0.0.77'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local, remote })
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0].id, 'profile:10')
})

test('7.1.12 both sides make the same edit', () => {
    const edited = body([profile('10', 'Item 10', '10.0.0.55'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local: edited, remote: edited })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.55')
})

test('7.1.13 different edits conflict, while the other side\'s new connection stays', () => {
    const local = body([profile('10', 'Item 10', '10.0.0.1'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const remote = body([
        profile('10', 'Item 10', '10.0.0.2'),
        profile('11', 'Item 11', '10.0.0.11'),
        profile('12', 'Item 12', '10.0.0.12'),
        profile('19', 'Item 19', '10.0.0.19'),
    ])
    const result = mergeSyncBodies({ ancestor, local, remote })
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0].id, 'profile:10')
    assert.ok(result.body.profiles.some((p: any) => p.id === '19'))
})

test('7.1.14 groups follow the same rules', () => {
    const base = body(ancestor.profiles, [{ id: 'g1', name: 'Customers' }])
    const added = mergeSyncBodies({
        ancestor: base,
        local: body(ancestor.profiles, [{ id: 'g1', name: 'Customers' }, { id: 'g2', name: 'New' }]),
        remote: base,
    })
    assert.equal(added.conflicts.length, 0)
    assert.ok(added.body.groups.some((g: any) => g.id === 'g2'))

    const renamed = mergeSyncBodies({
        ancestor: base,
        local: body(ancestor.profiles, [{ id: 'g1', name: 'Local name' }]),
        remote: body(ancestor.profiles, [{ id: 'g1', name: 'Folder name' }]),
    })
    assert.equal(renamed.conflicts.length, 1)
    assert.equal(renamed.conflicts[0].id, 'group:g1')
})

test('7.1.15 local-only settings stay on this computer', () => {
    const localProfile = { id: '10', type: 'local', name: 'Shell', options: { command: '/bin/zsh' } }
    const localStore = {
        appearance: { theme: 'local' },
        hotkeys: { copy: ['Ctrl-C'] },
        language: 'zh-CN',
        profiles: [localProfile],
    }
    const merged = mergeSyncBodies({
        ancestor: body([{ id: '10', type: 'local', name: 'Shell', options: {} }]),
        local: body([{ id: '10', type: 'local', name: 'Shell', options: {} }]),
        remote: body([{ id: '10', type: 'local', name: 'Renamed shell', options: {} }]),
    })
    const applied = applyMergedBodyPreservingLocal(localStore, merged.body)
    assert.equal(applied.appearance.theme, 'local')
    assert.deepEqual(applied.hotkeys.copy, ['Ctrl-C'])
    assert.equal(applied.language, 'zh-CN')
    assert.equal(applied.profiles[0].options.command, '/bin/zsh')
})

test('7.1.16 unlocked secrets merge per entry', () => {
    const result = mergeSyncBodies({
        ancestor,
        local: ancestor,
        remote: body([...ancestor.profiles, profile('19', 'Item 19', '10.0.0.19')]),
        ancestorSecrets: [password('10.0.0.10', 'old-10')],
        localSecrets: [password('10.0.0.10', 'new-10')],
        remoteSecrets: [password('10.0.0.10', 'old-10'), password('10.0.0.19', 'pw-19')],
    })
    assert.equal(result.conflicts.length, 0)
    assert.ok(result.secrets?.some(secret => secret.value === 'new-10'))
    assert.ok(result.secrets?.some(secret => secret.value === 'pw-19'))
})

test('7.1.17 different passwords conflict and the list has no plaintext', () => {
    const result = mergeSyncBodies({
        ancestor,
        local: ancestor,
        remote: ancestor,
        ancestorSecrets: [password('10.0.0.10', 'old')],
        localSecrets: [password('10.0.0.10', 'local-secret-value')],
        remoteSecrets: [password('10.0.0.10', 'folder-secret-value')],
    })
    assert.equal(result.conflicts.length, 1)
    const text = JSON.stringify(result.conflicts)
    assert.equal(text.includes('local-secret-value'), false)
    assert.equal(text.includes('folder-secret-value'), false)
})

test('7.1.18 deleting a password while the other side changes it conflicts', () => {
    const result = mergeSyncBodies({
        ancestor,
        local: ancestor,
        remote: ancestor,
        ancestorSecrets: [password('10.0.0.10', 'old')],
        localSecrets: [],
        remoteSecrets: [password('10.0.0.10', 'changed')],
    })
    assert.equal(result.conflicts.length, 1)
})

test('7.1.19 locked vault does not merge secrets or replace ciphertext', () => {
    const local = body(ancestor.profiles, [], { vault: { version: 2, contents: 'local-cipher' } })
    const remote = body(ancestor.profiles, [], { vault: { version: 2, contents: 'remote-cipher' } })
    assert.equal(mergeNeedsUnlock(true, local, remote), true)
    const result = mergeSyncBodies({ ancestor: local, local, remote, vaultLocked: true })
    assert.equal(result.needsUnlock, true)
    assert.equal(result.body.vault.contents, 'local-cipher')
    assert.equal(result.secrets, null)
})

test('7.1.20 vault format change asks and leaves the local vault in place', () => {
    const local = body(ancestor.profiles, [], { vault: { version: 1, contents: 'keep-me' } })
    const remote = body(ancestor.profiles, [], { vault: { version: 2, contents: 'other' } })
    const result = mergeSyncBodies({ ancestor: null, local, remote })
    assert.equal(result.needsAsk, true)
    assert.equal(result.body.vault.contents, 'keep-me')
})

test('7.1.21 first align with different content asks and does not auto-merge', () => {
    assert.equal(firstAlignNeedsAsk(false, false), true)
    assert.equal(firstAlignNeedsAsk(true, false), false)
    const diff = describeAlignmentDiff(
        body([profile('10', 'Item 10', '10.0.0.10')]),
        body([profile('10', 'Item 10', '10.0.0.10'), profile('19', 'Item 19', '10.0.0.19')]),
    )
    assert.deepEqual(diff.onlyOther, ['Item 19'])
})

test('7.1.22 torn pack is not merged', () => {
    assert.equal(mergeAllowedForPack(false), false)
    assert.equal(packHashesMatch('profiles: []\n', 'sha256:deadbeef'), false)
})

test('7.1.23 empty folder after a previous align waits', () => {
    assert.equal(emptyFolderDecision(true, false), 'wait')
    assert.equal(emptyFolderDecision(false, false), 'seed')
})

test('7.1.24 folder version change before write requires merge, not overwrite', () => {
    assert.equal(folderChangedSince(4, 'sha256:aaa', 5, 'sha256:bbb'), true)
    assert.equal(folderChangedSince(4, 'sha256:aaa', 4, 'sha256:aaa'), false)
})

test('7.1.25 conflict copy names are recognized and official names are not', () => {
    assert.equal(isConflictCopyName('state.v1.yaml'), false)
    assert.equal(isConflictCopyName('manifest.json'), false)
    assert.equal(isConflictCopyName('state.v1.conflict.yaml'), true)
    assert.equal(isConflictCopyName('state.v1-冲突.yaml'), true)
    assert.equal(isConflictCopyName('state.v1-DESKTOP-AB.yaml'), true)
    assert.equal(isConflictCopyName('state.v1 (conflicted copy 2026-01-01).yaml'), true)
})

test('7.1.26 decide later does not write a new official pack', () => {
    assert.equal(mayWriteWhileConflictPending(true), false)
    assert.equal(mayWriteWhileConflictPending(false), true)
})

test('7.1.27 import diff lists only-local, only-file, and both-different', () => {
    const diff = describeAlignmentDiff(
        body([profile('10', 'Local 10', '10.0.0.1'), profile('11', 'Item 11', '10.0.0.11')]),
        body([profile('10', 'File 10', '10.0.0.2'), profile('19', 'Item 19', '10.0.0.19')]),
    )
    assert.deepEqual(diff.onlyLocal, ['Item 11'])
    assert.deepEqual(diff.onlyOther, ['Item 19'])
    assert.deepEqual(diff.bothDifferent, ['Local 10'])
})

test('7.1.28 a delete marker stops an old copy from bringing the connection back', () => {
    const deleted = mergeSyncBodies({
        ancestor,
        local: body(ancestor.profiles.filter(p => p.id !== '10')),
        remote: ancestor,
    })
    const stale = body(ancestor.profiles)
    const again = mergeSyncBodies({
        ancestor: deleted.body,
        local: stale,
        remote: deleted.body,
    })
    assert.equal(again.body.profiles.some((p: any) => p.id === '10'), false)
})

test('7.1.29 existing encrypted and torn-pack rules still hold', () => {
    const plain = {
        encrypted: true,
        vault: { contents: 'blob' },
        profiles: [],
        appearance: { theme: 'x' },
        cloudDriveSync: { enabled: true },
    }
    const built = buildSyncBody(plain)
    assert.equal('appearance' in built, false)
    assert.equal(built.encrypted, true)
    const live = serializeSyncBody({ profiles: [{ id: 'p1' }, { id: 'p2' }], vault: { contents: 'x'.repeat(40) } })
    assert.equal(mayRepublishTornPack({ profiles: [{ id: 'p1' }] }, live, false), false)
    assert.match(contentHash(live), /^sha256:/)
})

test('9.1.1 three devices edit different connections', () => {
    const a = body([profile('10', 'Item 10', 'a-host'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const b = body([profile('10', 'Item 10', '10.0.0.10'), profile('11', 'Renamed 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const c = body([
        profile('10', 'Item 10', '10.0.0.10'),
        profile('11', 'Item 11', '10.0.0.11'),
        { ...profile('12', 'Item 12', '10.0.0.12'), options: { host: '10.0.0.12', user: 'u', port: 2200 } },
    ])
    const afterA = mergeSyncBodies({ ancestor, local: a, remote: ancestor })
    const afterB = mergeSyncBodies({ ancestor, local: b, remote: afterA.body })
    const afterC = mergeSyncBodies({ ancestor, local: c, remote: afterB.body })
    assert.equal(afterC.conflicts.length, 0)
    assert.equal(afterC.body.profiles.find((p: any) => p.id === '10').options.host, 'a-host')
    assert.equal(afterC.body.profiles.find((p: any) => p.id === '11').name, 'Renamed 11')
    assert.equal(afterC.body.profiles.find((p: any) => p.id === '12').options.port, 2200)
})

test('9.1.2 five devices each add one connection', () => {
    let folder: Record<string, any> = ancestor
    for (const id of ['A1', 'B1', 'C1', 'D1', 'E1']) {
        const local = body([...ancestor.profiles, profile(id, id, `10.0.0.${id.length}`)])
        const merged = mergeSyncBodies({ ancestor, local, remote: folder })
        assert.equal(merged.conflicts.length, 0)
        folder = merged.body
    }
    for (const id of ['A1', 'B1', 'C1', 'D1', 'E1']) {
        assert.ok(folder.profiles.some((p: any) => p.id === id))
    }
})

test('9.1.3 and 9.1.17 same connection conflicts while other devices\' additions stay', () => {
    const folder = body([
        profile('10', 'Item 10', 'host-a'),
        profile('11', 'Item 11', '10.0.0.11'),
        profile('12', 'Item 12', '10.0.0.12'),
        profile('C1', 'C1', '10.0.1.1'),
        profile('D1', 'D1', '10.0.1.2'),
        profile('E1', 'E1', '10.0.1.3'),
    ])
    const localB = body([profile('10', 'Item 10', 'host-b'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({ ancestor, local: localB, remote: folder })
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0].id, 'profile:10')
    for (const id of ['C1', 'D1', 'E1']) {
        assert.ok(result.body.profiles.some((p: any) => p.id === id))
    }
    const text = conflictListText(result.conflicts)
    assert.match(text, /sync folder/)
    assert.equal(text.includes('the other computer'), false)
    assert.equal(text.includes('host-a'), false)
    assert.equal(text.includes('host-b'), false)
})

test('9.1.5 and 9.1.7 offline device accepts a deletion that still has a marker', () => {
    const remote = body(ancestor.profiles.filter(p => p.id !== '10'), [], {
        syncTombstones: [{ kind: 'profile', id: '10', snapshot: profile('10', 'Item 10', '10.0.0.10') }],
    })
    const result = mergeSyncBodies({ ancestor, local: ancestor, remote })
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.body.profiles.some((p: any) => p.id === '10'), false)
    const again = mergeSyncBodies({ ancestor: remote, local: ancestor, remote })
    assert.equal(again.body.profiles.some((p: any) => p.id === '10'), false)
})

test('9.1.6 offline device that edited a deleted connection is asked', () => {
    const local = body([profile('10', 'Item 10', 'edited'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const remote = body(ancestor.profiles.filter(p => p.id !== '10'), [], {
        syncTombstones: [{ kind: 'profile', id: '10', snapshot: profile('10', 'Item 10', '10.0.0.10') }],
    })
    const result = mergeSyncBodies({ ancestor, local, remote })
    assert.equal(result.conflicts.some(item => item.id === 'profile:10'), true)
})

test('9.1.8 and 9.1.9 a newer folder version is merged again before write', () => {
    let folder: Record<string, any> = ancestor
    const additions = ['A1', 'B1', 'C1']
    let local = ancestor
    for (const id of additions) {
        assert.equal(folderChangedSince(1, 'old', 2, 'new'), true)
        local = body([...local.profiles, profile(id, id, '10.9.9.9')])
        const merged = mergeSyncBodies({ ancestor, local, remote: folder })
        folder = merged.body
    }
    for (const id of additions) {
        assert.ok(folder.profiles.some((p: any) => p.id === id))
    }
})

test('9.1.10 and 9.1.11 torn packs wait, and a held rewrite claim blocks another device', () => {
    assert.equal(mergeAllowedForPack(false), false)
    assert.equal(tornRewriteClaimAllowed('device-a', 1000, 'device-b'), false)
    assert.equal(tornRewriteClaimAllowed('device-a', 1000, 'device-a'), true)
    assert.equal(tornRewriteClaimAllowed('device-a', 70000, 'device-b'), true)
})

test('9.1.12 previously aligned devices wait when the folder is empty', () => {
    for (let i = 0; i < 5; i++) {
        assert.equal(emptyFolderDecision(true, false), 'wait')
    }
})

test('9.1.13 locked vault waits and keeps local ciphertext', () => {
    const local = body(ancestor.profiles, [], { vault: { version: 2, contents: 'local-only' } })
    const remote = body(ancestor.profiles, [], { vault: { version: 2, contents: 'has-new-secret' } })
    const result = mergeSyncBodies({ ancestor: local, local, remote, vaultLocked: true })
    assert.equal(result.needsUnlock, true)
    assert.equal(result.body.vault.contents, 'local-only')
})

test('9.1.14 fifth device first align asks with name lists', () => {
    assert.equal(firstAlignNeedsAsk(false, false), true)
    const diff = describeAlignmentDiff(
        body([profile('E-only', 'Only E', '10.0.0.8')]),
        body([...ancestor.profiles, profile('C1', 'C1', '10.0.1.1')]),
    )
    assert.ok(diff.onlyLocal.includes('Only E'))
    assert.ok(diff.onlyOther.includes('C1'))
})

test('9.1.15 complete conflict copies merge their new connections', () => {
    const official = ancestor
    const copyA = body([...ancestor.profiles, profile('copy-a', 'Copy A', '10.0.2.1')])
    const copyB = body([...ancestor.profiles, profile('copy-b', 'Copy B', '10.0.2.2')])
    const first = mergeSyncBodies({ ancestor, local: official, remote: copyA })
    const second = mergeSyncBodies({ ancestor, local: first.body, remote: copyB })
    assert.equal(second.conflicts.length, 0)
    assert.ok(second.body.profiles.some((p: any) => p.id === 'copy-a'))
    assert.ok(second.body.profiles.some((p: any) => p.id === 'copy-b'))
    assert.equal(isConflictCopyName('state.v1.yaml'), false)
})

test('9.1.16 incomplete conflict copy is not treated as a sync body', () => {
    assert.equal(syncBodyLooksComplete(null), false)
    assert.equal(syncBodyLooksComplete('partial'), false)
    assert.equal(syncBodyLooksComplete({ note: 'still downloading' }), false)
    assert.equal(syncBodyLooksComplete({ profiles: [] }), true)
})

test('login host change on one side and password change on the other is one conflict', () => {
    const local = body([profile('10', 'Item 10', '10.0.0.99'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')])
    const result = mergeSyncBodies({
        ancestor,
        local,
        remote: ancestor,
        ancestorSecrets: [password('10.0.0.10', 'old')],
        localSecrets: [password('10.0.0.99', 'old')],
        remoteSecrets: [password('10.0.0.10', 'changed')],
    })
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0].kind, 'login')
    const resolved = applyConflictChoices(result, local, ancestor, [password('10.0.0.99', 'old')], [password('10.0.0.10', 'changed')], {
        'login:10': 'remote',
    })
    assert.equal(resolved.body.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.10')
    assert.ok(resolved.secrets?.some(secret => secret.value === 'changed'))
})

test('two merges with unchanged secrets do not change the pack hash', () => {
    const secrets = [password('10.0.0.10', 'unchanged')]
    const vault = { version: 2, contents: 'same-ciphertext' }
    const aligned = mergeSyncBodies({
        ancestor: { ...ancestor, vault },
        local: { ...ancestor, vault },
        remote: { ...ancestor, vault },
        localSecrets: secrets,
        remoteSecrets: secrets,
        ancestorSecrets: secrets,
    })
    const folder = { ...aligned.body, vault }
    const folderHash = contentHash(serializeSyncBody(folder))
    let published = folder
    for (let i = 0; i < 2; i++) {
        const merged = mergeSyncBodies({
            ancestor: folder,
            local: published,
            remote: folder,
            localSecrets: secrets,
            remoteSecrets: secrets,
            ancestorSecrets: secrets,
        })
        assert.equal(secretListsEqual(merged.secrets, secrets), true)
        const kept = vaultCiphertextForMergedSecrets(merged.secrets, secrets, folder.vault, secrets, published.vault)
        assert.equal(kept, folder.vault)
        published = { ...merged.body, vault: kept }
        assert.equal(contentHash(serializeSyncBody(published)), folderHash)
    }
})

function packHash (syncBody: Record<string, any>): string {
    return contentHash(serializeSyncBody(syncBody))
}

function alignedPackBody (vault: Record<string, unknown>, secrets: ReturnType<typeof password>[]): Record<string, any> {
    const aligned = mergeSyncBodies({
        ancestor: { ...ancestor, vault, encrypted: true },
        local: { ...ancestor, vault, encrypted: true },
        remote: { ...ancestor, vault, encrypted: true },
        localSecrets: secrets,
        remoteSecrets: secrets,
        ancestorSecrets: secrets,
    })
    assert.equal(aligned.conflicts.length, 0)
    return { ...aligned.body, vault, encrypted: true }
}

function mergedPublishBody (
    ancestorBody: Record<string, any>,
    local: Record<string, any>,
    folder: Record<string, any>,
    secrets: ReturnType<typeof password>[],
): Record<string, any> {
    const merged = mergeSyncBodies({
        ancestor: ancestorBody,
        local,
        remote: folder,
        localSecrets: secrets,
        remoteSecrets: secrets,
        ancestorSecrets: secrets,
    })
    assert.equal(merged.conflicts.length, 0)
    const kept = vaultCiphertextForMergedSecrets(merged.secrets, secrets, folder.vault, secrets, local.vault)
    assert.notEqual(kept, 'reencrypt')
    return { ...merged.body, vault: kept }
}

test('same hash and a newer folder revision does not bump revision', () => {
    const secrets = [password('10.0.0.10', 'unchanged')]
    const folderVault = { version: 2, contents: 'folder-cipher', nonce: 'folder-nonce' }
    const localVault = { version: 2, contents: 'folder-cipher-local-disk', nonce: 'disk-nonce' }
    const folder = alignedPackBody(folderVault, secrets)
    const local = { ...folder, vault: localVault }
    const folderHash = packHash(folder)
    const nextBody = mergedPublishBody(folder, local, folder, secrets)
    assert.equal(packHash(nextBody), folderHash)
    assert.equal(folderPackAlreadyHasBody(nextBody, folderHash), true)
    assert.equal(shouldPublishMergedBody(nextBody, local, folder, folderHash), false)

    let revision = 10
    const baseRevision = 9
    assert.notEqual(baseRevision, revision)
    if (shouldPublishMergedBody(nextBody, local, folder, folderHash)) {
        revision += 1
    }
    assert.equal(revision, 10)
})

test('local vault blob differing from the folder blob does not bump revision when secrets are unchanged', () => {
    const secrets = [password('10.0.0.10', 'unchanged')]
    const folderVault = { version: 2, contents: 'x'.repeat(18388), nonce: 'pack-nonce' }
    const localVault = { version: 2, contents: 'y'.repeat(18412), nonce: 'disk-nonce' }
    const folder = alignedPackBody(folderVault, secrets)
    const localAfterApply = { ...folder, vault: localVault }
    const nextBody = mergedPublishBody(folder, localAfterApply, folder, secrets)
    const folderHash = packHash(folder)
    assert.equal(nextBody.vault.contents.length, 18388)
    assert.equal(localAfterApply.vault.contents.length, 18412)
    assert.equal(nextBody.vault.contents, folderVault.contents)
    assert.equal(shouldPublishMergedBody(nextBody, localAfterApply, folder, folderHash), false)
})

test('a real profile change still publishes', () => {
    const secrets = [password('10.0.0.10', 'unchanged')]
    const vault = { version: 2, contents: 'same-ciphertext' }
    const folder = alignedPackBody(vault, secrets)
    const local = {
        ...folder,
        profiles: [profile('10', 'Item 10', '10.0.0.99'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')],
    }
    const nextBody = mergedPublishBody(folder, local, folder, secrets)
    const folderHash = packHash(folder)
    assert.notEqual(packHash(nextBody), folderHash)
    assert.equal(nextBody.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.99')
    assert.equal(shouldPublishMergedBody(nextBody, local, folder, folderHash), true)

    let revision = 10
    let published = folder
    if (shouldPublishMergedBody(nextBody, local, folder, folderHash)) {
        revision += 1
        published = nextBody
    }
    assert.equal(revision, 11)
    assert.equal(published.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.99')
})

test('the other device seeing a real publish does not publish again', () => {
    const secrets = [password('10.0.0.10', 'unchanged')]
    const folderVault = { version: 2, contents: 'folder-cipher', nonce: 'folder-nonce' }
    const otherLocalVault = { version: 2, contents: 'other-disk-cipher', nonce: 'other-nonce' }
    const previous = alignedPackBody(folderVault, secrets)
    const publisherLocal = {
        ...previous,
        profiles: [profile('10', 'Item 10', '10.0.0.99'), profile('11', 'Item 11', '10.0.0.11'), profile('12', 'Item 12', '10.0.0.12')],
    }
    const published = mergedPublishBody(previous, publisherLocal, previous, secrets)
    const publishedHash = packHash(published)
    assert.equal(shouldPublishMergedBody(published, publisherLocal, previous, packHash(previous)), true)

    const otherLocal = { ...previous, vault: otherLocalVault }
    const otherNext = mergedPublishBody(previous, otherLocal, published, secrets)
    assert.equal(otherNext.profiles.find((p: any) => p.id === '10').options.host, '10.0.0.99')
    assert.equal(packHash(otherNext), publishedHash)
    assert.equal(shouldPublishMergedBody(otherNext, otherLocal, published, publishedHash), false)

    let revision = 11
    if (shouldPublishMergedBody(otherNext, otherLocal, published, publishedHash)) {
        revision += 1
    }
    assert.equal(revision, 11)
})

test('sync pack does not contain the master password', () => {
    const masterPassword = 'correct-horse-battery'
    const folder = {
        ...ancestor,
        vault: { version: 2, contents: 'ciphertext-only', nonce: 'abc' },
    }
    assert.equal(syncPackContainsSecretText(folder, masterPassword), false)
    assert.equal(serializeSyncBody(folder).includes(masterPassword), false)
})

test('alignment diff labels can follow the UI language', () => {
    const text = formatAlignmentDiff(
        { onlyLocal: [], onlyOther: [], bothDifferent: [] },
        'the sync folder',
        {
            onlyLocal: '只在这台电脑上',
            onlyOther: '只在同步文件夹里',
            bothDifferent: '两边都有，但不一样',
            none: '（没有）',
        },
    )
    assert.equal(text.includes('Only on this computer'), false)
    assert.match(text, /只在这台电脑上/)
})

test('font conflict does not drop an unrelated new connection', () => {
    const local = { ...ancestor, terminal: { fontSize: 14 } }
    const remote = { ...body([...ancestor.profiles, profile('19', 'Item 19', '10.0.0.19')]), terminal: { fontSize: 18 } }
    const base = { ...ancestor, terminal: { fontSize: 12 } }
    const result = mergeSyncBodies({ ancestor: base, local, remote })
    assert.equal(result.conflicts.some(item => item.id === 'setting:terminal'), true)
    assert.ok(result.body.profiles.some((p: any) => p.id === '19'))
})

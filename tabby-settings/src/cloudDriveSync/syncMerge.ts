import deepClone from 'clone-deep'
import { applySyncBodyToLocal, contentHash, serializeSyncBody, syncBodiesEqual } from './syncState'

export type ConflictChoice = 'local'|'remote'|'later'

export interface SyncConflict {
    id: string
    kind: 'profile'|'group'|'secret'|'login'|'setting'|'vault'
    /** Human-readable line. Never contains a password or key file. */
    label: string
    localSummary: string
    folderSummary: string
    note: string
}

export interface VaultSecretLike {
    type: string
    key: unknown
    value?: string
}

export interface MergeInput {
    ancestor: Record<string, any>|null
    local: Record<string, any>
    remote: Record<string, any>
    localSecrets?: VaultSecretLike[]|null
    remoteSecrets?: VaultSecretLike[]|null
    ancestorSecrets?: VaultSecretLike[]|null
    /** When true, secret entries are not merged. */
    vaultLocked?: boolean
    /** Wording for the other side. Sync uses the folder; import uses the file. */
    otherSideName?: string
}

export interface MergeResult {
    body: Record<string, any>
    conflicts: SyncConflict[]
    secrets: VaultSecretLike[]|null
    needsUnlock: boolean
    needsAsk: boolean
    askReason: string|null
}

export interface AlignmentDiff {
    onlyLocal: string[]
    onlyOther: string[]
    bothDifferent: string[]
}

export interface Tombstone {
    kind: 'profile'|'group'|'secret'
    id: string
    snapshot: any
}

const FOLDER_NOTE = 'The version in the sync folder may already include changes from other computers. It is not necessarily one computer\'s own copy.'

const SKIP_TOP_LEVEL = new Set([
    'profiles',
    'groups',
    'vault',
    'syncTombstones',
    'version',
    'appearance',
    'hotkeys',
    'language',
    'accessibility',
    'configSync',
    'cloudDriveSync',
])

function sortValue (value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortValue)
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            out[key] = sortValue((value as Record<string, unknown>)[key])
        }
        return out
    }
    return value
}

export function stableStringify (value: unknown): string {
    return JSON.stringify(sortValue(value))
}

export function itemsEqual (a: unknown, b: unknown): boolean {
    return stableStringify(a) === stableStringify(b)
}

export function secretId (secret: VaultSecretLike): string {
    return `${secret.type}:${stableStringify(secret.key)}`
}

function profileName (profile: any, fallback: string): string {
    if (profile && typeof profile.name === 'string' && profile.name) {
        return profile.name
    }
    return fallback
}

function byId (items: any[]|undefined): Map<string, any> {
    const map = new Map<string, any>()
    for (const item of items ?? []) {
        if (item?.id != null) {
            map.set(String(item.id), item)
        }
    }
    return map
}

function tombstoneKey (kind: Tombstone['kind'], id: string): string {
    return `${kind}:${id}`
}

function capitalize (text: string): string {
    if (!text) {
        return text
    }
    return text.charAt(0).toUpperCase() + text.slice(1)
}

function readTombstones (body: Record<string, any>|null|undefined): Map<string, Tombstone> {
    const map = new Map<string, Tombstone>()
    const list = body?.syncTombstones
    if (!Array.isArray(list)) {
        return map
    }
    for (const entry of list) {
        if (entry?.kind && entry?.id != null) {
            map.set(tombstoneKey(entry.kind, String(entry.id)), {
                kind: entry.kind,
                id: String(entry.id),
                snapshot: entry.snapshot,
            })
        }
    }
    return map
}

function conflict (
    id: string,
    kind: SyncConflict['kind'],
    label: string,
    localSummary: string,
    folderSummary: string,
    otherSideName: string,
): SyncConflict {
    const note = otherSideName === 'the sync folder'
        ? FOLDER_NOTE
        : `The other copy is ${otherSideName}.`
    return { id, kind, label, localSummary, folderSummary, note }
}

interface SidePick {
    value: any|undefined
    deleted: boolean
    conflict: boolean
}

function pickSide (ancestor: any|undefined, local: any|undefined, remote: any|undefined): SidePick {
    const localChanged = !itemsEqual(local ?? null, ancestor ?? null)
    const remoteChanged = !itemsEqual(remote ?? null, ancestor ?? null)
    if (!localChanged && !remoteChanged) {
        return { value: local ?? remote, deleted: local == null && remote == null && ancestor == null, conflict: false }
    }
    if (localChanged && !remoteChanged) {
        return { value: local, deleted: local == null, conflict: false }
    }
    if (!localChanged && remoteChanged) {
        return { value: remote, deleted: remote == null, conflict: false }
    }
    if (itemsEqual(local ?? null, remote ?? null)) {
        return { value: local, deleted: local == null, conflict: false }
    }
    return { value: local, deleted: false, conflict: true }
}

function mergeCollection (
    kind: 'profile'|'group',
    ancestorItems: any[],
    localItems: any[],
    remoteItems: any[],
    tombstones: Map<string, Tombstone>,
    conflicts: SyncConflict[],
    otherSideName: string,
): { items: any[], tombstones: Tombstone[] } {
    const ancestor = byId(ancestorItems)
    const local = byId(localItems)
    const remote = byId(remoteItems)
    const ids = new Set<string>([...ancestor.keys(), ...local.keys(), ...remote.keys()])
    for (const stone of tombstones.values()) {
        if (stone.kind === kind) {
            ids.add(stone.id)
        }
    }
    const kept: any[] = []
    const nextStones: Tombstone[] = []
    for (const id of ids) {
        const stone = tombstones.get(tombstoneKey(kind, id))
        const a = ancestor.get(id)
        const l = local.get(id)
        const r = remote.get(id)
        const noun = kind === 'profile' ? 'Connection' : 'Group'
        const name = profileName(l ?? r ?? a ?? stone?.snapshot, id)

        if (stone && r == null) {
            if (l == null) {
                nextStones.push(stone)
                continue
            }
            const unchanged = itemsEqual(l, stone.snapshot) || (a != null && itemsEqual(l, a))
            if (unchanged) {
                nextStones.push(stone)
                continue
            }
            conflicts.push(conflict(
                `${kind}:${id}`,
                kind,
                `${noun} "${name}": this computer changed it, and ${otherSideName} deleted it.`,
                'This computer still has a changed copy.',
                `${capitalize(otherSideName)} deleted it.`,
                otherSideName,
            ))
            kept.push(deepClone(l))
            nextStones.push(stone)
            continue
        }

        const picked = pickSide(a, l, r)
        if (picked.conflict) {
            const localGone = l == null
            const remoteGone = r == null
            let label = `${noun} "${name}": this computer and ${otherSideName} changed it differently.`
            if (localGone && !remoteGone) {
                label = `${noun} "${name}": this computer deleted it, and ${otherSideName} changed it.`
            } else if (!localGone && remoteGone) {
                label = `${noun} "${name}": this computer changed it, and ${otherSideName} deleted it.`
            }
            conflicts.push(conflict(
                `${kind}:${id}`,
                kind,
                label,
                localGone ? 'This computer deleted it.' : 'This computer has its own copy.',
                remoteGone ? `${capitalize(otherSideName)} deleted it.` : `${capitalize(otherSideName)} has a different copy.`,
                otherSideName,
            ))
            if (l != null) {
                kept.push(deepClone(l))
            }
            continue
        }
        if (picked.deleted || picked.value == null) {
            if (a != null || l != null || r != null || stone) {
                nextStones.push({
                    kind,
                    id,
                    snapshot: deepClone(a ?? l ?? r ?? stone?.snapshot ?? { id }),
                })
            }
            continue
        }
        kept.push(deepClone(picked.value))
    }
    return { items: kept, tombstones: nextStones }
}

function secretsById (secrets: VaultSecretLike[]|null|undefined): Map<string, VaultSecretLike> {
    const map = new Map<string, VaultSecretLike>()
    for (const secret of secrets ?? []) {
        map.set(secretId(secret), secret)
    }
    return map
}

function secretPayloadEqual (a: VaultSecretLike|undefined, b: VaultSecretLike|undefined): boolean {
    if (a == null && b == null) {
        return true
    }
    if (a == null || b == null) {
        return false
    }
    return a.type === b.type && itemsEqual(a.key, b.key) && a.value === b.value
}

function profileEndpoints (profile: any): string[] {
    const host = profile?.options?.host
    const user = profile?.options?.user
    const port = profile?.options?.port
    if (host == null) {
        return []
    }
    return [`${user ?? ''}@${host}:${port ?? ''}`]
}

function secretEndpoint (secret: VaultSecretLike|undefined): string|null {
    const key = secret?.key as { user?: string, host?: string, port?: number }|undefined
    if (key?.host == null) {
        return null
    }
    return `${key.user ?? ''}@${key.host}:${key.port ?? ''}`
}

function relatedProfileName (
    secret: VaultSecretLike|undefined,
    profiles: { ancestor: any[], local: any[], remote: any[] },
): string|null {
    if (secret?.type !== 'ssh:password') {
        return null
    }
    const endpoint = secretEndpoint(secret)
    for (const profile of [...profiles.local, ...profiles.remote, ...profiles.ancestor]) {
        if (profileEndpoints(profile).includes(endpoint ?? '')) {
            return profileName(profile, String(profile.id))
        }
    }
    return null
}

function scrubSecret (secret: VaultSecretLike|undefined): VaultSecretLike|undefined {
    if (!secret) {
        return undefined
    }
    return { type: secret.type, key: deepClone(secret.key) }
}

function secretConflict (
    id: string,
    secret: VaultSecretLike|undefined,
    profiles: { ancestor: any[], local: any[], remote: any[] },
    otherSideName: string,
    localAction: string,
    remoteAction: string,
): SyncConflict {
    const related = relatedProfileName(secret, profiles)
    const what = secret?.type === 'ssh:password'
        ? (related ? `Password for "${related}"` : 'A saved login password')
        : secret?.type === 'ssh:key-passphrase'
            ? 'A private-key passphrase'
            : secret?.type === 'file'
                ? 'A private-key file in the vault'
                : 'A vault entry'
    return conflict(
        `secret:${id}`,
        'secret',
        `${what}: this computer and ${otherSideName} are not the same.`,
        localAction === 'deleted' ? 'This computer deleted it.' : 'This computer has its own copy.',
        remoteAction === 'deleted' ? `${capitalize(otherSideName)} deleted it.` : `${capitalize(otherSideName)} has a different copy.`,
        otherSideName,
    )
}

function mergeSecrets (
    ancestorSecrets: VaultSecretLike[],
    localSecrets: VaultSecretLike[],
    remoteSecrets: VaultSecretLike[],
    tombstones: Map<string, Tombstone>,
    conflicts: SyncConflict[],
    otherSideName: string,
    profiles: { ancestor: any[], local: any[], remote: any[] },
): { secrets: VaultSecretLike[], tombstones: Tombstone[] } {
    const ancestor = secretsById(ancestorSecrets)
    const local = secretsById(localSecrets)
    const remote = secretsById(remoteSecrets)
    const ids = new Set<string>([...ancestor.keys(), ...local.keys(), ...remote.keys()])
    for (const stone of tombstones.values()) {
        if (stone.kind === 'secret') {
            ids.add(stone.id)
        }
    }
    const kept: VaultSecretLike[] = []
    const nextStones: Tombstone[] = []
    for (const id of ids) {
        const stone = tombstones.get(tombstoneKey('secret', id))
        const a = ancestor.get(id)
        const l = local.get(id)
        const r = remote.get(id)
        if (stone && r == null) {
            if (l == null || secretPayloadEqual(l, stone.snapshot) || (a != null && secretPayloadEqual(l, a))) {
                nextStones.push(stone)
                continue
            }
            conflicts.push(secretConflict(id, l, profiles, otherSideName, 'changed', 'deleted'))
            kept.push(deepClone(l))
            nextStones.push(stone)
            continue
        }
        const localChanged = !secretPayloadEqual(l, a)
        const remoteChanged = !secretPayloadEqual(r, a)
        if (!localChanged && !remoteChanged) {
            if (l ?? r) {
                kept.push(deepClone(l ?? r))
            }
            continue
        }
        if (localChanged && !remoteChanged) {
            if (l) {
                kept.push(deepClone(l))
            } else {
                nextStones.push({ kind: 'secret', id, snapshot: scrubSecret(a ?? r) })
            }
            continue
        }
        if (!localChanged && remoteChanged) {
            if (r) {
                kept.push(deepClone(r))
            } else {
                nextStones.push({ kind: 'secret', id, snapshot: scrubSecret(a ?? l) })
            }
            continue
        }
        if (secretPayloadEqual(l, r)) {
            if (l) {
                kept.push(deepClone(l))
            } else {
                nextStones.push({ kind: 'secret', id, snapshot: scrubSecret(a) })
            }
            continue
        }
        const localGone = l == null
        const remoteGone = r == null
        conflicts.push(secretConflict(
            id,
            l ?? r ?? a,
            profiles,
            otherSideName,
            localGone ? 'deleted' : 'changed',
            remoteGone ? 'deleted' : 'changed',
        ))
        if (l) {
            kept.push(deepClone(l))
        }
    }
    return { secrets: kept, tombstones: nextStones }
}

function secretPayloadView (secret: VaultSecretLike): string {
    return `${secretId(secret)}=${secret.value ?? ''}`
}

function loginTouched (ancestor: any, local: any, remote: any, ancestorSecrets: VaultSecretLike[], localSecrets: VaultSecretLike[], remoteSecrets: VaultSecretLike[]): { local: boolean, remote: boolean } {
    const endpoints = new Set<string>([
        ...profileEndpoints(ancestor),
        ...profileEndpoints(local),
        ...profileEndpoints(remote),
    ])
    const related = (secrets: VaultSecretLike[]) => secrets.filter(secret => secret.type === 'ssh:password' && endpoints.has(secretEndpoint(secret) ?? ''))
    const localProfileChanged = !itemsEqual(local ?? null, ancestor ?? null)
    const remoteProfileChanged = !itemsEqual(remote ?? null, ancestor ?? null)
    const localPass = related(localSecrets).map(secretPayloadView).sort()
    const remotePass = related(remoteSecrets).map(secretPayloadView).sort()
    const ancestorPass = related(ancestorSecrets).map(secretPayloadView).sort()
    return {
        local: localProfileChanged || !itemsEqual(localPass, ancestorPass),
        remote: remoteProfileChanged || !itemsEqual(remotePass, ancestorPass),
    }
}

function loginView (profile: any, secrets: VaultSecretLike[], a: any, l: any, r: any): unknown {
    const endpoints = new Set<string>([...profileEndpoints(a), ...profileEndpoints(l), ...profileEndpoints(r)])
    const related = secrets
        .filter(secret => secret.type === 'ssh:password' && endpoints.has(secretEndpoint(secret) ?? ''))
        .map(secret => ({ id: secretId(secret), value: secret.value ?? '' }))
        .sort((x, y) => x.id.localeCompare(y.id))
    return { profile: profile ?? null, passwords: related }
}

function collapseLoginConflicts (
    ancestor: Record<string, any>,
    local: Record<string, any>,
    remote: Record<string, any>,
    ancestorSecrets: VaultSecretLike[],
    localSecrets: VaultSecretLike[],
    remoteSecrets: VaultSecretLike[],
    conflicts: SyncConflict[],
    otherSideName: string,
): SyncConflict[] {
    const ancestorProfiles = byId(ancestor.profiles)
    const localProfiles = byId(local.profiles)
    const remoteProfiles = byId(remote.profiles)
    const ids = new Set<string>([...ancestorProfiles.keys(), ...localProfiles.keys(), ...remoteProfiles.keys()])
    const drop = new Set<string>()
    const extra: SyncConflict[] = []
    for (const id of ids) {
        const a = ancestorProfiles.get(id)
        const l = localProfiles.get(id)
        const r = remoteProfiles.get(id)
        const touched = loginTouched(a, l, r, ancestorSecrets, localSecrets, remoteSecrets)
        if (!touched.local || !touched.remote) {
            continue
        }
        const localLogin = loginView(l, localSecrets, a, l, r)
        const remoteLogin = loginView(r, remoteSecrets, a, l, r)
        if (itemsEqual(localLogin, remoteLogin)) {
            continue
        }
        const name = profileName(l ?? r ?? a, id)
        extra.push(conflict(
            `login:${id}`,
            'login',
            `Connection "${name}" and its password: this computer and ${otherSideName} changed this login differently.`,
            'This computer has its own copy of this login.',
            `${capitalize(otherSideName)} has a different copy of this login.`,
            otherSideName,
        ))
        drop.add(`profile:${id}`)
        const endpoints = new Set<string>([...profileEndpoints(a), ...profileEndpoints(l), ...profileEndpoints(r)])
        for (const secret of [...localSecrets, ...remoteSecrets, ...ancestorSecrets]) {
            if (secret.type === 'ssh:password' && endpoints.has(secretEndpoint(secret) ?? '')) {
                drop.add(`secret:${secretId(secret)}`)
            }
        }
    }
    return [...conflicts.filter(item => !drop.has(item.id)), ...extra]
}

function withoutKey (body: Record<string, any>, key: string): Record<string, any> {
    const next: Record<string, any> = {}
    for (const [entryKey, value] of Object.entries(body)) {
        if (entryKey !== key) {
            next[entryKey] = value
        }
    }
    return next
}

function mergeTopLevel (
    ancestor: Record<string, any>,
    local: Record<string, any>,
    remote: Record<string, any>,
    body: Record<string, any>,
    conflicts: SyncConflict[],
    otherSideName: string,
): Record<string, any> {
    const keys = new Set<string>([...Object.keys(ancestor), ...Object.keys(local), ...Object.keys(remote)])
    for (const key of keys) {
        if (SKIP_TOP_LEVEL.has(key)) {
            continue
        }
        const picked = pickSide(ancestor[key], local[key], remote[key])
        if (picked.conflict) {
            conflicts.push(conflict(
                `setting:${key}`,
                'setting',
                `Setting "${key}": this computer and ${otherSideName} changed it differently.`,
                'This computer has its own copy.',
                `${capitalize(otherSideName)} has a different copy.`,
                otherSideName,
            ))
            if (local[key] !== undefined) {
                body[key] = deepClone(local[key])
            }
            continue
        }
        if (picked.value === undefined) {
            body = withoutKey(body, key)
        } else {
            body[key] = deepClone(picked.value)
        }
    }
    return body
}

function vaultFormatProblem (ancestor: Record<string, any>|null, local: Record<string, any>, remote: Record<string, any>): string|null {
    const localVersion = local.vault?.version ?? null
    const remoteVersion = remote.vault?.version ?? null
    const ancestorVersion = ancestor?.vault?.version ?? null
    if (localVersion != null && remoteVersion != null && localVersion !== remoteVersion) {
        const localChanged = localVersion !== ancestorVersion
        const remoteChanged = remoteVersion !== ancestorVersion
        if (localChanged && remoteChanged || ancestor == null) {
            return 'The vault format on this computer and in the other copy is not the same.'
        }
        if (localChanged || remoteChanged) {
            return null
        }
        return 'The vault format on this computer and in the other copy is not the same.'
    }
    return null
}

export function vaultCiphertextsDiffer (local: Record<string, any>, remote: Record<string, any>): boolean {
    const left = local.vault?.contents ?? null
    const right = remote.vault?.contents ?? null
    return left !== right
}

export function mergeNeedsUnlock (vaultLocked: boolean, local: Record<string, any>, remote: Record<string, any>): boolean {
    return vaultLocked && vaultCiphertextsDiffer(local, remote)
}

/**
 * Three-way merge of two sync bodies against the last aligned ancestor.
 * A null ancestor means the caller confirmed a first merge; missing items are treated as absent, not deleted.
 */
export function mergeSyncBodies (input: MergeInput): MergeResult {
    const otherSideName = input.otherSideName ?? 'the sync folder'
    const ancestor = input.ancestor ?? {}
    const local = input.local
    const remote = input.remote
    const conflicts: SyncConflict[] = []

    if (input.vaultLocked && mergeNeedsUnlock(true, local, remote)) {
        return {
            body: deepClone(local),
            conflicts: [],
            secrets: null,
            needsUnlock: true,
            needsAsk: false,
            askReason: 'Unlock the vault before passwords can be merged.',
        }
    }

    const formatProblem = vaultFormatProblem(input.ancestor, local, remote)
    if (formatProblem) {
        return {
            body: deepClone(local),
            conflicts: [conflict(
                'vault:format',
                'vault',
                formatProblem,
                'This computer keeps its current vault.',
                `${capitalize(otherSideName)} has a different vault format.`,
                otherSideName,
            )],
            secrets: null,
            needsUnlock: false,
            needsAsk: true,
            askReason: formatProblem,
        }
    }

    let body: Record<string, any> = {}
    body = mergeTopLevel(ancestor, local, remote, body, conflicts, otherSideName)

    const tombstones = readTombstones(ancestor)
    for (const stone of readTombstones(local).values()) {
        tombstones.set(tombstoneKey(stone.kind, stone.id), stone)
    }
    for (const stone of readTombstones(remote).values()) {
        const key = tombstoneKey(stone.kind, stone.id)
        if (!tombstones.has(key)) {
            tombstones.set(key, stone)
        }
    }

    const profiles = mergeCollection(
        'profile',
        ancestor.profiles ?? [],
        local.profiles ?? [],
        remote.profiles ?? [],
        tombstones,
        conflicts,
        otherSideName,
    )
    const groups = mergeCollection(
        'group',
        ancestor.groups ?? [],
        local.groups ?? [],
        remote.groups ?? [],
        tombstones,
        conflicts,
        otherSideName,
    )

    let secrets: VaultSecretLike[]|null = null
    let secretStones: Tombstone[] = []
    if (input.localSecrets && input.remoteSecrets) {
        const mergedSecrets = mergeSecrets(
            input.ancestorSecrets ?? [],
            input.localSecrets,
            input.remoteSecrets,
            tombstones,
            conflicts,
            otherSideName,
            { ancestor: ancestor.profiles ?? [], local: local.profiles ?? [], remote: remote.profiles ?? [] },
        )
        secrets = mergedSecrets.secrets
        secretStones = mergedSecrets.tombstones
        const collapsed = collapseLoginConflicts(
            ancestor,
            local,
            remote,
            input.ancestorSecrets ?? [],
            input.localSecrets,
            input.remoteSecrets,
            conflicts,
            otherSideName,
        )
        conflicts.length = 0
        conflicts.push(...collapsed)
    }

    body.profiles = profiles.items
    body.groups = groups.items
    body.version = Math.max(local.version ?? 0, remote.version ?? 0, ancestor.version ?? 0)
    if (local.vault !== undefined || remote.vault !== undefined) {
        // Ciphertext is replaced by the caller after secrets are merged.
        // Until then, keep the local blob so a locked or unfinished merge cannot drop it.
        body.vault = deepClone(local.vault ?? remote.vault)
    }
    if (local.encrypted !== undefined || remote.encrypted !== undefined) {
        const picked = pickSide(ancestor.encrypted, local.encrypted, remote.encrypted)
        if (!picked.conflict) {
            body.encrypted = picked.value
        } else {
            body.encrypted = local.encrypted
            conflicts.push(conflict(
                'setting:encrypted',
                'setting',
                `Setting "encrypted": this computer and ${otherSideName} changed it differently.`,
                'This computer has its own copy.',
                `${capitalize(otherSideName)} has a different copy.`,
                otherSideName,
            ))
        }
    }

    const stones = [...profiles.tombstones, ...groups.tombstones, ...secretStones]
    const stoneMap = new Map<string, Tombstone>()
    for (const stone of stones) {
        stoneMap.set(tombstoneKey(stone.kind, stone.id), stone)
    }
    // Keep delete markers even when the item is already absent, so a long-offline
    // computer cannot bring the item back by treating it as a new addition.
    for (const stone of tombstones.values()) {
        const key = tombstoneKey(stone.kind, stone.id)
        if (!stoneMap.has(key)) {
            const stillPresent = stone.kind === 'profile'
                ? profiles.items.some(item => String(item.id) === stone.id)
                : stone.kind === 'group'
                    ? groups.items.some(item => String(item.id) === stone.id)
                    : (secrets ?? []).some(secret => secretId(secret) === stone.id)
            if (!stillPresent) {
                stoneMap.set(key, stone)
            }
        }
    }
    body.syncTombstones = [...stoneMap.values()]

    return {
        body,
        conflicts,
        secrets,
        needsUnlock: false,
        needsAsk: false,
        askReason: null,
    }
}

export function applyConflictChoices (
    merged: MergeResult,
    local: Record<string, any>,
    remote: Record<string, any>,
    localSecrets: VaultSecretLike[]|null,
    remoteSecrets: VaultSecretLike[]|null,
    choices: Partial<Record<string, 'local'|'remote'>>,
): MergeResult {
    let body = deepClone(merged.body)
    let secrets = merged.secrets ? merged.secrets.map(secret => deepClone(secret)) : null
    const localProfiles = byId(local.profiles)
    const remoteProfiles = byId(remote.profiles)
    const localGroups = byId(local.groups)
    const remoteGroups = byId(remote.groups)

    const replaceItem = (list: any[], id: string, item: any|undefined) => {
        const next = list.filter(entry => String(entry.id) !== id)
        if (item) {
            next.push(deepClone(item))
        }
        return next
    }

    for (const item of merged.conflicts) {
        const choice = choices[item.id]
        if (choice !== 'local' && choice !== 'remote') {
            continue
        }
        if (item.kind === 'profile' || item.kind === 'login') {
            const id = item.id.slice(item.id.indexOf(':') + 1)
            const source = choice === 'local' ? localProfiles.get(id) : remoteProfiles.get(id)
            body.profiles = replaceItem(body.profiles ?? [], id, source)
            if (item.kind === 'login' && secrets && localSecrets && remoteSecrets) {
                const profile = source ?? (choice === 'local' ? localProfiles.get(id) : remoteProfiles.get(id))
                const endpoints = new Set<string>([
                    ...profileEndpoints(localProfiles.get(id)),
                    ...profileEndpoints(remoteProfiles.get(id)),
                    ...profileEndpoints(profile),
                ])
                secrets = secrets.filter(secret => !(secret.type === 'ssh:password' && endpoints.has(secretEndpoint(secret) ?? '')))
                const chosenSecrets = (choice === 'local' ? localSecrets : remoteSecrets)
                    .filter(secret => secret.type === 'ssh:password' && endpoints.has(secretEndpoint(secret) ?? ''))
                secrets.push(...chosenSecrets.map(secret => deepClone(secret)))
            }
        } else if (item.kind === 'group') {
            const id = item.id.slice('group:'.length)
            const source = choice === 'local' ? localGroups.get(id) : remoteGroups.get(id)
            body.groups = replaceItem(body.groups ?? [], id, source)
        } else if (item.kind === 'secret' && secrets && localSecrets && remoteSecrets) {
            const id = item.id.slice('secret:'.length)
            secrets = secrets.filter(secret => secretId(secret) !== id)
            const source = (choice === 'local' ? localSecrets : remoteSecrets).find(secret => secretId(secret) === id)
            if (source) {
                secrets.push(deepClone(source))
            }
        } else if (item.kind === 'setting') {
            const key = item.id.slice('setting:'.length)
            const source = choice === 'local' ? local[key] : remote[key]
            if (source === undefined) {
                body = withoutKey(body, key)
            } else {
                body[key] = deepClone(source)
            }
        }
    }

    return {
        ...merged,
        body,
        secrets,
        conflicts: merged.conflicts.filter(item => choices[item.id] !== 'local' && choices[item.id] !== 'remote'),
    }
}

export function describeAlignmentDiff (local: Record<string, any>, other: Record<string, any>): AlignmentDiff {
    const localProfiles = byId(local.profiles)
    const otherProfiles = byId(other.profiles)
    const onlyLocal: string[] = []
    const onlyOther: string[] = []
    const bothDifferent: string[] = []
    for (const [id, profile] of localProfiles) {
        const theirs = otherProfiles.get(id)
        if (!theirs) {
            onlyLocal.push(profileName(profile, id))
        } else if (!itemsEqual(profile, theirs)) {
            bothDifferent.push(profileName(profile, id))
        }
    }
    for (const [id, profile] of otherProfiles) {
        if (!localProfiles.has(id)) {
            onlyOther.push(profileName(profile, id))
        }
    }
    return { onlyLocal, onlyOther, bothDifferent }
}

export function formatAlignmentDiff (diff: AlignmentDiff, otherSideName: string, labels?: {
    onlyLocal: string
    onlyOther: string
    bothDifferent: string
    none: string
}): string {
    const onlyLocal = labels?.onlyLocal ?? 'Only on this computer'
    const onlyOther = labels?.onlyOther ?? `Only in ${otherSideName}`
    const bothDifferent = labels?.bothDifferent ?? 'On both, but different'
    const none = labels?.none ?? '(none)'
    const lines = [
        `${onlyLocal}: ${diff.onlyLocal.join(', ') || none}`,
        `${onlyOther}: ${diff.onlyOther.join(', ') || none}`,
        `${bothDifferent}: ${diff.bothDifferent.join(', ') || none}`,
    ]
    return lines.join('\n')
}

export function secretListsEqual (a: VaultSecretLike[]|null|undefined, b: VaultSecretLike[]|null|undefined): boolean {
    const left = [...a ?? []].map(secret => `${secretId(secret)}=${secret.value ?? ''}`).sort()
    const right = [...b ?? []].map(secret => `${secretId(secret)}=${secret.value ?? ''}`).sort()
    return itemsEqual(left, right)
}

/**
 * Re-encrypting unchanged secrets creates a new vault blob and a new pack hash.
 * Keep the folder ciphertext when the merged secrets are already the folder secrets.
 */
export function vaultCiphertextForMergedSecrets (
    mergedSecrets: VaultSecretLike[]|null,
    folderSecrets: VaultSecretLike[]|null,
    folderVault: unknown,
    localSecrets: VaultSecretLike[]|null,
    localVault: unknown,
): unknown|'reencrypt' {
    if (!mergedSecrets) {
        return folderVault ?? localVault ?? 'reencrypt'
    }
    if (folderVault && secretListsEqual(mergedSecrets, folderSecrets)) {
        return folderVault
    }
    if (localVault && secretListsEqual(mergedSecrets, localSecrets)) {
        return localVault
    }
    return 'reencrypt'
}

export function folderPackAlreadyHasBody (body: Record<string, any>, folderContentHash: string|null): boolean {
    return !!folderContentHash && contentHash(serializeSyncBody(body)) === folderContentHash
}

/**
 * A write that keeps the folder contentHash still increments revision.
 * The other computer then leaves the aligned short-circuit and writes again.
 * Skip the write when the body that would be published already matches the folder hash.
 * Local bytes may still differ, for example when this computer keeps its own vault blob.
 */
export function shouldPublishMergedBody (
    nextBody: Record<string, any>,
    localAfterApply: Record<string, any>,
    folderBody: Record<string, any>|null,
    folderContentHash: string|null,
): boolean {
    if (folderPackAlreadyHasBody(nextBody, folderContentHash)) {
        return false
    }
    if (!syncBodiesEqual(localAfterApply, nextBody)) {
        return true
    }
    if (!folderBody) {
        return true
    }
    return !syncBodiesEqual(nextBody, folderBody)
}

export function syncPackContainsSecretText (body: Record<string, any>, secretText: string): boolean {
    if (!secretText) {
        return false
    }
    return JSON.stringify(body).includes(secretText)
}

export function firstAlignNeedsAsk (hasAncestor: boolean, localEqualsOther: boolean): boolean {
    return !hasAncestor && !localEqualsOther
}

export function mergeAllowedForPack (hashesMatch: boolean): boolean {
    return hashesMatch
}

export function emptyFolderDecision (previouslyAligned: boolean, userConfirmedNewFolder: boolean): 'seed'|'wait' {
    if (!previouslyAligned) {
        return 'seed'
    }
    return userConfirmedNewFolder ? 'seed' : 'wait'
}

export function folderChangedSince (expectedRevision: number|null, expectedHash: string|null, currentRevision: number|null, currentHash: string|null): boolean {
    return expectedRevision !== currentRevision || expectedHash !== currentHash
}

export function isConflictCopyName (name: string): boolean {
    const lower = name.toLowerCase()
    if (!lower.endsWith('.yaml') && !lower.endsWith('.yml') && !lower.endsWith('.json')) {
        return false
    }
    if (lower === 'manifest.json' || lower === 'state.v1.yaml' || lower === 'manifest.json.bak' || lower === 'state.v1.yaml.bak') {
        return false
    }
    if (lower.includes('conflict') || name.includes('冲突') || lower.includes('conflicted copy')) {
        return true
    }
    // OneDrive: original name plus the computer name, e.g. state.v1-DESKTOP.yaml
    if (/^state\.v1-.+\.ya?ml$/.test(lower) || /^manifest-.+\.json$/.test(lower)) {
        return true
    }
    return false
}

export function syncBodyLooksComplete (parsed: unknown): boolean {
    if (!parsed || typeof parsed !== 'object') {
        return false
    }
    const body = parsed as Record<string, any>
    return Array.isArray(body.profiles) || Array.isArray(body.groups) || body.vault != null
}

export function tornRewriteClaimAllowed (claimDeviceId: string|null, claimAgeMs: number|null, selfDeviceId: string, ttlMs = 60000): boolean {
    if (!claimDeviceId || claimAgeMs == null || claimAgeMs >= ttlMs) {
        return true
    }
    return claimDeviceId === selfDeviceId
}

export function mayWriteWhileConflictPending (conflictPending: boolean): boolean {
    return !conflictPending
}

export function applyMergedBodyPreservingLocal (localStore: Record<string, any>, mergedBody: Record<string, any>): Record<string, any> {
    return applySyncBodyToLocal(localStore, mergedBody)
}

export function conflictListText (conflicts: SyncConflict[]): string {
    return conflicts.map(item => `${item.label}\n${item.note}`).join('\n')
}

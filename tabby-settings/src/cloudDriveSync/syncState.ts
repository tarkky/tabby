import * as crypto from 'crypto'
import * as yaml from 'js-yaml'
import deepClone from 'clone-deep'

const LOCAL_PROFILE_OPTION_KEYS = ['command', 'args', 'homeDirArgs', 'cwd', 'env', 'fsBase', 'shellType'] as const

const EXCLUDED_TOP_LEVEL_KEYS = new Set([
    'appearance',
    'hotkeys',
    'language',
    'accessibility',
    'configSync',
    'cloudDriveSync',
])

function mergeProfiles (localProfiles: any[], remoteProfiles: any[]): any[] {
    const localById = new Map(localProfiles.map(p => [p.id, p]))
    const remoteById = new Map(remoteProfiles.map(p => [p.id, p]))
    const ids = new Set([...localById.keys(), ...remoteById.keys()])
    const result: any[] = []
    for (const id of ids) {
        const local = localById.get(id)
        const remote = remoteById.get(id)
        if (!remote) {
            result.push(deepClone(local))
            continue
        }
        if (!local) {
            result.push(deepClone(remote))
            continue
        }
        const merged = deepClone(remote)
        if (merged.type === 'local' && local.type === 'local') {
            merged.options = { ...merged.options }
            for (const k of LOCAL_PROFILE_OPTION_KEYS) {
                if (local.options?.[k] !== undefined) {
                    merged.options[k] = local.options[k]
                }
            }
        }
        result.push(merged)
    }
    return result
}

export function buildSyncBody (store: Record<string, any>): Record<string, any> {
    const cloned = deepClone(store)
    const body: Record<string, any> = {}
    for (const [key, value] of Object.entries(cloned)) {
        if (!EXCLUDED_TOP_LEVEL_KEYS.has(key)) {
            body[key] = value
        }
    }
    for (const profile of body.profiles ?? []) {
        if (profile.type === 'local' && profile.options) {
            const nextOptions: Record<string, any> = {}
            for (const [key, value] of Object.entries(profile.options)) {
                if (!(LOCAL_PROFILE_OPTION_KEYS as readonly string[]).includes(key)) {
                    nextOptions[key] = value
                }
            }
            profile.options = nextOptions
        }
    }
    return body
}

export function serializeSyncBody (body: Record<string, any>): string {
    return yaml.dump(body)
}

export function contentHash (bodyYaml: string): string {
    const digest = crypto.createHash('sha256').update(bodyYaml, 'utf8').digest('hex')
    return `sha256:${digest}`
}

export function parseSyncBody (yamlText: string): Record<string, any> {
    return yaml.load(yamlText) as Record<string, any>
}

export function applySyncBodyToLocal (localStore: Record<string, any>, syncBody: Record<string, any>): Record<string, any> {
    const merged = deepClone(syncBody)
    merged.appearance = deepClone(localStore.appearance)
    merged.hotkeys = deepClone(localStore.hotkeys)
    if (localStore.language !== undefined) {
        merged.language = localStore.language
    }
    merged.accessibility = deepClone(localStore.accessibility)
    merged.configSync = deepClone(localStore.configSync)
    merged.cloudDriveSync = deepClone(localStore.cloudDriveSync)
    merged.profiles = mergeProfiles(localStore.profiles ?? [], syncBody.profiles ?? [])
    merged.version = Math.max(localStore.version ?? 0, syncBody.version ?? 0)
    return merged
}

export function syncBodiesEqual (a: Record<string, any>, b: Record<string, any>): boolean {
    return contentHash(serializeSyncBody(a)) === contentHash(serializeSyncBody(b))
}

export function isDriveRootPath (folderPath: string): boolean {
    const normalized = folderPath.replace(/[/\\]+$/, '')
    return /^[a-zA-Z]:$/.test(normalized) || normalized === '/'
}

export function packHashesMatch (stateYaml: string, manifestHash: string): boolean {
    return contentHash(stateYaml) === manifestHash
}

/** True when this deviceId wrote the current (possibly torn) manifest. */
export function isManifestWriter (manifestDeviceId: string|undefined, localDeviceId: string): boolean {
    return !!manifestDeviceId && !!localDeviceId && manifestDeviceId === localDeviceId
}

export interface SyncBodyCompleteness {
    profiles: number
    groups: number
    vaultSecrets: number
    vaultContentsLen: number
}

/** Counts used to decide which computer may replace a torn pack. */
export function syncBodyCompleteness (body: Record<string, any>|null|undefined): SyncBodyCompleteness {
    const store = body ?? {}
    const profiles = Array.isArray(store.profiles) ? store.profiles.length : 0
    const groups = Array.isArray(store.groups) ? store.groups.length : 0
    const vault = store.vault
    const vaultSecrets = vault && Array.isArray(vault.secrets) ? vault.secrets.length : 0
    const vaultContentsLen = vault && typeof vault.contents === 'string' ? vault.contents.length : 0
    return { profiles, groups, vaultSecrets, vaultContentsLen }
}

export function compareSyncBodyCompleteness (local: SyncBodyCompleteness, live: SyncBodyCompleteness): number {
    if (local.profiles !== live.profiles) {
        return local.profiles - live.profiles
    }
    if (local.vaultSecrets !== live.vaultSecrets) {
        return local.vaultSecrets - live.vaultSecrets
    }
    if (local.vaultContentsLen !== live.vaultContentsLen) {
        return local.vaultContentsLen - live.vaultContentsLen
    }
    if (local.groups !== live.groups) {
        return local.groups - live.groups
    }
    return 0
}

export function localHasSyncContent (body: Record<string, any>|null|undefined): boolean {
    const score = syncBodyCompleteness(body)
    return score.profiles > 0 || score.vaultSecrets > 0 || score.vaultContentsLen > 0
}

/**
 * Torn pack republish:
 * - Never rewrite only because this computer wrote the torn manifest.
 * - A thinner local config/vault waits.
 * - The previous writer may rewrite only when local content is strictly fuller
 *   than the readable live state body.
 * - Any other computer with local profiles/vault at least as complete as the
 *   live state may rewrite a consistent pair from its current config + vault.
 */
export function mayRepublishTornPack (
    localBody: Record<string, any>,
    liveStateYaml: string,
    isWriter: boolean,
): boolean {
    if (!localHasSyncContent(localBody)) {
        return false
    }
    let liveBody: Record<string, any> = {}
    try {
        const parsed: unknown = parseSyncBody(liveStateYaml)
        if (parsed && typeof parsed === 'object') {
            liveBody = parsed as Record<string, any>
        }
    } catch {
        liveBody = {}
    }
    const cmp = compareSyncBodyCompleteness(syncBodyCompleteness(localBody), syncBodyCompleteness(liveBody))
    if (cmp < 0) {
        return false
    }
    if (isWriter) {
        return cmp > 0
    }
    return true
}

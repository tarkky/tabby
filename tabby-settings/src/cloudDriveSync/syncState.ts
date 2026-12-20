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

/** Only the device that wrote the current manifest may republish a torn pack. */
export function isManifestWriter (manifestDeviceId: string|undefined, localDeviceId: string): boolean {
    return !!manifestDeviceId && !!localDeviceId && manifestDeviceId === localDeviceId
}

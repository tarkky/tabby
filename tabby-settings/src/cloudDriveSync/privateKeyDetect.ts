/**
 * Shared helpers for detecting / resolving SSH private key paths
 * (OpenSSH PEM and PuTTY .ppk) for vault import.
 */
import { fileURLToPath, pathToFileURL } from 'url'
import * as path from 'path'

export function privateKeyPath (pk: unknown): string|null {
    if (typeof pk === 'string') {
        return pk
    }
    if (pk && typeof pk === 'object' && typeof (pk as any).id === 'string') {
        return (pk as any).id
    }
    return null
}

/**
 * Profiles often store keys as `file:///path` (Electron FileProvider).
 * Resolve that to a real filesystem path when possible.
 */
export function resolvePrivateKeyFsPath (raw: string): string|null {
    if (!raw || raw.startsWith('vault://')) {
        return null
    }
    try {
        if (raw.startsWith('file:')) {
            return fileURLToPath(raw)
        }
    } catch {
        // fall through — may be a malformed file: URL
    }
    if (raw.startsWith('file://')) {
        return raw.substring('file://'.length)
    }
    return raw
}

export function isPuttyPrivateKey (contents: Buffer, fsPathOrName: string): boolean {
    const head = contents.subarray(0, 80).toString('utf8')
    if (head.startsWith('PuTTY-User-Key-File-')) {
        return true
    }
    return fsPathOrName.toLowerCase().endsWith('.ppk') && !/BEGIN [\w ]*PRIVATE KEY/.test(head)
}

export function isOpenSSHOrPemPrivateKey (contents: Buffer): boolean {
    const head = contents.subarray(0, 200).toString('utf8')
    return /BEGIN [\w ]*PRIVATE KEY/.test(head) || head.includes('BEGIN OPENSSH PRIVATE KEY')
}

/** True when a profile key entry refers to the same local file as `selectedFsPath`. */
export function profileKeyMatchesSelectedPath (storedRaw: string, selectedFsPath: string): boolean {
    if (!storedRaw || storedRaw.startsWith('vault://') || !selectedFsPath) {
        return false
    }
    const selectedNorm = path.normalize(selectedFsPath)
    if (storedRaw === selectedFsPath || storedRaw === selectedNorm) {
        return true
    }
    try {
        if (storedRaw === pathToFileURL(selectedFsPath).href) {
            return true
        }
    } catch {
        // ignore
    }
    const resolved = resolvePrivateKeyFsPath(storedRaw)
    if (resolved && path.normalize(resolved) === selectedNorm) {
        return true
    }
    // Same basename: common after restore when the folder moved but the filename did not.
    if (path.basename(resolved ?? storedRaw).toLowerCase() === path.basename(selectedNorm).toLowerCase()) {
        return true
    }
    return false
}

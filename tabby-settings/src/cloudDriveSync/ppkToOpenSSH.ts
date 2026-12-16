/**
 * Convert PuTTY .ppk private keys to OpenSSH/PEM for vault storage.
 * Uses ppk-to-openssh (pure JS; PPK v2/v3).
 */
import { parseFromString, PPKError } from 'ppk-to-openssh'

export type PpkConvertFailureReason = 'passphrase_required' | 'wrong_passphrase' | 'error'

export interface PpkConvertSuccess {
    ok: true
    /** Unencrypted OpenSSH/PEM private key text */
    privateKey: string
}

export interface PpkConvertFailure {
    ok: false
    reason: PpkConvertFailureReason
    message: string
    code?: string
}

export type PpkConvertResult = PpkConvertSuccess | PpkConvertFailure

function isPpkError (err: unknown): err is PPKError {
    return !!err && typeof err === 'object' && (err as { name?: string }).name === 'PPKError'
}

function failureFromError (err: unknown): PpkConvertFailure {
    if (isPpkError(err)) {
        if (err.code === 'PASSPHRASE_REQUIRED') {
            return {
                ok: false,
                reason: 'passphrase_required',
                message: err.message,
                code: err.code,
            }
        }
        if (err.code === 'INVALID_MAC') {
            return {
                ok: false,
                reason: 'wrong_passphrase',
                message: err.message,
                code: err.code,
            }
        }
        return {
            ok: false,
            reason: 'error',
            message: err.message,
            code: err.code,
        }
    }
    return {
        ok: false,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
    }
}

/** True when the PPK header declares Encryption other than none. */
export function ppkHeaderRequiresPassphrase (contents: Buffer|string): boolean {
    const text = typeof contents === 'string' ? contents : contents.toString('utf8')
    const match = /^Encryption:\s*(.+)$/m.exec(text)
    if (!match) {
        return false
    }
    return match[1].trim().toLowerCase() !== 'none'
}

/**
 * Convert PPK text to OpenSSH private key.
 * Pass an empty passphrase for unencrypted keys.
 */
export async function convertPpkToOpenSSH (
    ppkContent: string,
    passphrase = '',
): Promise<PpkConvertResult> {
    try {
        const result = await parseFromString(ppkContent, passphrase)
        if (!result.privateKey) {
            return { ok: false, reason: 'error', message: 'Conversion produced no private key' }
        }
        return { ok: true, privateKey: result.privateKey }
    } catch (err) {
        return failureFromError(err)
    }
}

/**
 * Try empty passphrase, then each candidate, stopping on first success.
 * Does not prompt — callers supply candidates (vault, session, user).
 */
export async function convertPpkWithPassphraseCandidates (
    ppkContent: string,
    candidates: (string|null|undefined)[],
): Promise<PpkConvertResult> {
    const tried = new Set<string>()
    let last: PpkConvertResult = {
        ok: false,
        reason: 'passphrase_required',
        message: 'Passphrase required',
    }

    for (const raw of candidates) {
        const passphrase = raw ?? ''
        if (tried.has(passphrase)) {
            continue
        }
        tried.add(passphrase)
        const result = await convertPpkToOpenSSH(ppkContent, passphrase)
        if (result.ok) {
            return result
        }
        last = result
        // Unencrypted / non-passphrase failures should not keep trying
        if (result.reason === 'error' && result.code !== 'INVALID_MAC' && result.code !== 'PASSPHRASE_REQUIRED') {
            return result
        }
    }
    return last
}

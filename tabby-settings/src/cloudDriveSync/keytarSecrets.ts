import * as keytar from 'keytar'

export interface KeytarInventory {
    sshPasswords: number
    keyPassphrases: number
    sshPasswordReadFailed: boolean
    keyPassphraseReadFailed: boolean
}

function sshProfiles (profiles: any[]): any[] {
    return profiles.filter(p => p.type === 'ssh')
}

function keytarKeyForConnection (profile: any): string {
    let key = `ssh@${profile.options.host}`
    if (profile.options.port) {
        key = `ssh@${profile.options.host}:${profile.options.port}`
    }
    return key
}

function keytarKeyForPrivateKey (id: string): string {
    return `ssh-private-key:${id}`
}

export async function inventoryKeytar (profiles: any[], vaultEnabled: boolean): Promise<KeytarInventory> {
    const result: KeytarInventory = {
        sshPasswords: 0,
        keyPassphrases: 0,
        sshPasswordReadFailed: false,
        keyPassphraseReadFailed: false,
    }
    if (vaultEnabled) {
        return result
    }
    for (const profile of sshProfiles(profiles)) {
        const account = profile.options?.user
        if (!account) {
            continue
        }
        try {
            const pwd = await keytar.getPassword(keytarKeyForConnection(profile), account)
            if (pwd) {
                result.sshPasswords++
            }
        } catch {
            result.sshPasswordReadFailed = true
        }
        for (const pk of profile.options?.privateKeys ?? []) {
            const id = typeof pk === 'string' ? pk : pk?.id
            if (!id) {
                continue
            }
            try {
                const pp = await keytar.getPassword(keytarKeyForPrivateKey(id), 'user')
                if (pp) {
                    result.keyPassphrases++
                }
            } catch {
                result.keyPassphraseReadFailed = true
            }
        }
    }
    return result
}

export async function migrateKeytarToVault (profiles: any[], vault: {
    isEnabled: () => boolean
    addSecret: (s: any) => Promise<void>
    addSecrets: (s: any[]) => Promise<void>
    load: () => Promise<any>
}): Promise<void> {
    if (!vault.isEnabled()) {
        return
    }
    const secrets: any[] = []
    for (const profile of sshProfiles(profiles)) {
        const account = profile.options?.user
        if (account) {
            try {
                const pwd = await keytar.getPassword(keytarKeyForConnection(profile), account)
                if (pwd) {
                    secrets.push({
                        type: 'ssh:password',
                        key: {
                            user: account,
                            host: profile.options.host,
                            port: profile.options.port,
                        },
                        value: pwd,
                    })
                    await keytar.deletePassword(keytarKeyForConnection(profile), account)
                }
            } catch { /* ignore */ }
        }
        for (const pk of profile.options?.privateKeys ?? []) {
            const id = typeof pk === 'string' ? pk : pk?.id
            if (!id) {
                continue
            }
            try {
                const pp = await keytar.getPassword(keytarKeyForPrivateKey(id), 'user')
                if (pp) {
                    secrets.push({
                        type: 'ssh:key-passphrase',
                        key: { hash: id },
                        value: pp,
                    })
                    await keytar.deletePassword(keytarKeyForPrivateKey(id), 'user')
                }
            } catch { /* ignore */ }
        }
    }
    if (secrets.length) {
        await vault.addSecrets(secrets)
    }
}

export function keytarHasMigratableSecrets (inventory: KeytarInventory): boolean {
    return inventory.sshPasswords > 0 || inventory.keyPassphrases > 0
}

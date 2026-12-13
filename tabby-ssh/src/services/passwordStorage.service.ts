import * as keytar from 'keytar'
import { Injectable } from '@angular/core'
import { VaultService } from 'tabby-core'
import { SSHProfile } from '../api'

export const VAULT_SECRET_TYPE_PASSWORD = 'ssh:password'
export const VAULT_SECRET_TYPE_PASSPHRASE = 'ssh:key-passphrase'

@Injectable({ providedIn: 'root' })
export class PasswordStorageService {
    constructor (private vault: VaultService) { }

    async savePassword (profile: SSHProfile, password: string, username?: string): Promise<void> {
        const account = username ?? profile.options.user
        if (this.vault.isEnabled()) {
            const key = this.getVaultKeyForConnection(profile, account)
            this.vault.addSecret({ type: VAULT_SECRET_TYPE_PASSWORD, key, value: password })
        } else {
            if (!account) {
                return
            }
            const key = this.getKeytarKeyForConnection(profile)
            return keytar.setPassword(key, account, password)
        }
    }

    async deletePassword (profile: SSHProfile, username?: string): Promise<void> {
        const account = username ?? profile.options.user
        if (this.vault.isEnabled()) {
            const key = this.getVaultKeyForConnection(profile, account)
            this.vault.removeSecret(VAULT_SECRET_TYPE_PASSWORD, key)
        } else {
            if (!account) {
                return
            }
            const key = this.getKeytarKeyForConnection(profile)
            await keytar.deletePassword(key, account)
        }
    }

    async loadPassword (profile: SSHProfile, username?: string): Promise<string|null> {
        const account = username ?? profile.options.user
        if (this.vault.isEnabled()) {
            const key = this.getVaultKeyForConnection(profile, account)
            return (await this.vault.getSecret(VAULT_SECRET_TYPE_PASSWORD, key))?.value ?? null
        } else {
            if (!account) {
                return null
            }
            const key = this.getKeytarKeyForConnection(profile)
            try {
                return await keytar.getPassword(key, account)
            } catch (e) {
                console.warn(`Failed to load stored password for ${account}@${profile.options.host}:${profile.options.port ?? 22}`, e)
                return null
            }
        }
    }

    async savePrivateKeyPassword (id: string, password: string): Promise<void> {
        if (this.vault.isEnabled()) {
            const key = this.getVaultKeyForPrivateKey(id)
            this.vault.addSecret({ type: VAULT_SECRET_TYPE_PASSPHRASE, key, value: password })
        } else {
            const key = this.getKeytarKeyForPrivateKey(id)
            return keytar.setPassword(key, 'user', password)
        }
    }

    async deletePrivateKeyPassword (id: string): Promise<void> {
        if (this.vault.isEnabled()) {
            const key = this.getVaultKeyForPrivateKey(id)
            this.vault.removeSecret(VAULT_SECRET_TYPE_PASSPHRASE, key)
        } else {
            const key = this.getKeytarKeyForPrivateKey(id)
            await keytar.deletePassword(key, 'user')
        }
    }

    async loadPrivateKeyPassword (id: string): Promise<string|null> {
        if (this.vault.isEnabled()) {
            const key = this.getVaultKeyForPrivateKey(id)
            return (await this.vault.getSecret(VAULT_SECRET_TYPE_PASSPHRASE, key))?.value ?? null
        } else {
            const key = this.getKeytarKeyForPrivateKey(id)
            return keytar.getPassword(key, 'user')
        }
    }

    private getKeytarKeyForConnection (profile: SSHProfile): string {
        let key = `ssh@${profile.options.host}`
        if (profile.options.port) {
            key = `ssh@${profile.options.host}:${profile.options.port}`
        }
        return key
    }

    private getKeytarKeyForPrivateKey (id: string): string {
        return `ssh-private-key:${id}`
    }

    private getVaultKeyForConnection (profile: SSHProfile, username?: string) {
        return {
            user: username ?? profile.options.user,
            host: profile.options.host,
            port: profile.options.port,
        }
    }

    private getVaultKeyForPrivateKey (id: string) {
        return { hash: id }
    }

    isSshProfile (profile: { type?: string }): profile is SSHProfile {
        return profile.type === 'ssh'
    }

    async keytarPasswordExists (profile: SSHProfile): Promise<'yes'|'no'|'failed'> {
        if (this.vault.isEnabled()) {
            return 'no'
        }
        const account = profile.options.user
        if (!account) {
            return 'no'
        }
        try {
            const key = this.getKeytarKeyForConnection(profile)
            const pwd = await keytar.getPassword(key, account)
            return pwd ? 'yes' : 'no'
        } catch {
            return 'failed'
        }
    }

    async keytarPassphraseExists (id: string): Promise<'yes'|'no'|'failed'> {
        if (this.vault.isEnabled()) {
            return 'no'
        }
        try {
            const key = this.getKeytarKeyForPrivateKey(id)
            const pwd = await keytar.getPassword(key, 'user')
            return pwd ? 'yes' : 'no'
        } catch {
            return 'failed'
        }
    }

    async loadKeytarPassword (profile: SSHProfile): Promise<string|null> {
        const account = profile.options.user
        if (!account) {
            return null
        }
        try {
            return await keytar.getPassword(this.getKeytarKeyForConnection(profile), account)
        } catch {
            return null
        }
    }

    async loadKeytarPassphrase (id: string): Promise<string|null> {
        try {
            return await keytar.getPassword(this.getKeytarKeyForPrivateKey(id), 'user')
        } catch {
            return null
        }
    }

    async migrateKeytarSecretsForProfiles (profiles: SSHProfile[]): Promise<void> {
        if (!this.vault.isEnabled()) {
            return
        }
        for (const profile of profiles) {
            const pwd = await this.loadKeytarPassword(profile)
            if (pwd) {
                await this.savePassword(profile, pwd)
                if (profile.options.user) {
                    await keytar.deletePassword(this.getKeytarKeyForConnection(profile), profile.options.user)
                }
            }
            for (const pk of profile.options.privateKeys ?? []) {
                const id = typeof pk === 'string' ? pk : pk.id
                if (!id) {
                    continue
                }
                const pp = await this.loadKeytarPassphrase(id)
                if (pp) {
                    await this.savePrivateKeyPassword(id, pp)
                    await keytar.deletePassword(this.getKeytarKeyForPrivateKey(id), 'user')
                }
            }
        }
    }
}

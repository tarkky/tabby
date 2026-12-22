import * as crypto from 'crypto'
import { promisify } from 'util'
import { Injectable, NgZone } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { AsyncSubject, Subject, Observable } from 'rxjs'
import { wrapPromise, serializeFunction } from '../utils'
import { UnlockVaultModalComponent } from '../components/unlockVaultModal.component'
import { NotificationsService } from './notifications.service'
import { SelectorService } from './selector.service'
import { FileProvider } from '../api/fileProvider'
import { PlatformService } from '../api/platform'

const PBKDF_ITERATIONS = 100000
const PBKDF_DIGEST = 'sha512'
const CRYPT_ALG_V1 = 'aes-256-cbc'
const CRYPT_KEY_LENGTH = 256 / 8

const ARGON2_MEMORY_KIB = 19456
const ARGON2_PASSES = 2
const ARGON2_PARALLELISM = 1
const V2_SALT_LENGTH = 16
const V2_NONCE_LENGTH = 12
const SCRYPT_N = 131072
const SCRYPT_R = 8
const SCRYPT_P = 1

export interface StoredVaultV1 {
    version: 1
    contents: string
    keySalt: string
    iv: string
}

export interface StoredVaultV2KdfParamsArgon2 {
    memoryKiB: number
    passes: number
    parallelism: number
    salt: string
}

export interface StoredVaultV2KdfParamsScrypt {
    N: number
    r: number
    p: number
    salt: string
}

export interface StoredVaultV2 {
    version: 2
    kdf: 'argon2id' | 'scrypt'
    kdfParams: StoredVaultV2KdfParamsArgon2 | StoredVaultV2KdfParamsScrypt
    cipher: 'aes-256-gcm'
    nonce: string
    tag: string
    contents: string
}

export type StoredVault = StoredVaultV1 | StoredVaultV2

export interface VaultSecret {
    type: string
    key: VaultSecretKey
    value: string
}

export interface VaultFileSecret extends VaultSecret {
    key: {
        id: string
        description: string
    }
}

export interface Vault {
    config: any
    secrets: VaultSecret[]
}

// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface VaultSecretKey { }

function migrateVaultContent (content: any): Vault {
    return {
        config: content.config,
        secrets: content.secrets ?? [],
    }
}

function nodeSupportsArgon2 (): boolean {
    return parseFloat(process.versions.node) >= 24.7 && typeof (crypto as any).argon2Sync === 'function'
}

export function isStoredVaultV1 (vault: StoredVault): vault is StoredVaultV1 {
    return vault.version === 1
}

export function isStoredVaultV2 (vault: StoredVault): vault is StoredVaultV2 {
    return vault.version === 2
}

function deriveVaultKeyV1 (passphrase: string, salt: Buffer): Promise<Buffer> {
    return promisify(crypto.pbkdf2)(
        Buffer.from(passphrase),
        salt,
        PBKDF_ITERATIONS,
        CRYPT_KEY_LENGTH,
        PBKDF_DIGEST,
    )
}

function deriveVaultKeyV2 (passphrase: string, vault: StoredVaultV2): Buffer {
    const salt = Buffer.from(vault.kdfParams.salt, 'hex')
    if (vault.kdf === 'argon2id') {
        const p = vault.kdfParams as StoredVaultV2KdfParamsArgon2
        return (crypto as any).argon2Sync(Buffer.from(passphrase), salt, {
            type: (crypto as any).argon2.argon2id,
            memory: p.memoryKiB,
            passes: p.passes,
            parallelism: p.parallelism,
            hashLength: CRYPT_KEY_LENGTH,
        })
    }
    const p = vault.kdfParams as StoredVaultV2KdfParamsScrypt
    return crypto.scryptSync(Buffer.from(passphrase), salt, CRYPT_KEY_LENGTH, {
        N: p.N,
        r: p.r,
        p: p.p,
        maxmem: 256 * 1024 * 1024,
    })
}

function buildVaultV2Aad (vault: StoredVaultV2): Buffer {
    if (vault.kdf === 'argon2id') {
        const p = vault.kdfParams as StoredVaultV2KdfParamsArgon2
        return Buffer.from(`2|argon2id|${p.memoryKiB}|${p.passes}|${p.parallelism}|aes-256-gcm`, 'utf-8')
    }
    const p = vault.kdfParams as StoredVaultV2KdfParamsScrypt
    return Buffer.from(`2|scrypt|${p.N}|${p.r}|${p.p}|aes-256-gcm`, 'utf-8')
}

async function encryptVaultV2 (content: Vault, passphrase: string): Promise<StoredVaultV2> {
    const salt = await promisify(crypto.randomBytes)(V2_SALT_LENGTH)
    const nonce = await promisify(crypto.randomBytes)(V2_NONCE_LENGTH)
    const useArgon2 = nodeSupportsArgon2()

    const key = useArgon2
        ? (crypto as any).argon2Sync(Buffer.from(passphrase), salt, {
            type: (crypto as any).argon2.argon2id,
            memory: ARGON2_MEMORY_KIB,
            passes: ARGON2_PASSES,
            parallelism: ARGON2_PARALLELISM,
            hashLength: CRYPT_KEY_LENGTH,
        }) as Buffer
        : crypto.scryptSync(Buffer.from(passphrase), salt, CRYPT_KEY_LENGTH, {
            N: SCRYPT_N,
            r: SCRYPT_R,
            p: SCRYPT_P,
            maxmem: 256 * 1024 * 1024,
        })

    const stored: StoredVaultV2 = useArgon2
        ? {
            version: 2,
            kdf: 'argon2id',
            kdfParams: {
                memoryKiB: ARGON2_MEMORY_KIB,
                passes: ARGON2_PASSES,
                parallelism: ARGON2_PARALLELISM,
                salt: salt.toString('hex'),
            },
            cipher: 'aes-256-gcm',
            nonce: nonce.toString('hex'),
            tag: '',
            contents: '',
        }
        : {
            version: 2,
            kdf: 'scrypt',
            kdfParams: {
                N: SCRYPT_N,
                r: SCRYPT_R,
                p: SCRYPT_P,
                salt: salt.toString('hex'),
            },
            cipher: 'aes-256-gcm',
            nonce: nonce.toString('hex'),
            tag: '',
            contents: '',
        }

    const plaintext = JSON.stringify(content)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(buildVaultV2Aad(stored))
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
    stored.contents = encrypted.toString('base64')
    stored.tag = cipher.getAuthTag().toString('hex')
    return stored
}

async function decryptVaultV1 (vault: StoredVaultV1, passphrase: string): Promise<Vault> {
    const keySalt = Buffer.from(vault.keySalt, 'hex')
    const key = await deriveVaultKeyV1(passphrase, keySalt)
    const iv = Buffer.from(vault.iv, 'hex')
    const encrypted = Buffer.from(vault.contents, 'base64')

    const decipher = crypto.createDecipheriv(CRYPT_ALG_V1, key, iv)
    const plaintext = decipher.update(encrypted, undefined, 'utf-8') + decipher.final('utf-8')
    return migrateVaultContent(JSON.parse(plaintext))
}

function decryptVaultV2 (vault: StoredVaultV2, passphrase: string): Vault {
    let key: Buffer = Buffer.alloc(0)
    try {
        key = deriveVaultKeyV2(passphrase, vault)
    } catch {
        throw new Error('Vault passphrase or ciphertext is invalid')
    }
    const nonce = Buffer.from(vault.nonce, 'hex')
    const tag = Buffer.from(vault.tag, 'hex')
    const encrypted = Buffer.from(vault.contents, 'base64')

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(buildVaultV2Aad(vault))
    decipher.setAuthTag(tag)
    try {
        const plaintext = decipher.update(encrypted, undefined, 'utf-8') + decipher.final('utf-8')
        return migrateVaultContent(JSON.parse(plaintext))
    } catch {
        throw new Error('Vault passphrase or ciphertext is invalid')
    }
}

async function decryptStoredVault (vault: StoredVault, passphrase: string): Promise<Vault> {
    if (isStoredVaultV2(vault)) {
        return decryptVaultV2(vault, passphrase)
    }
    if (isStoredVaultV1(vault)) {
        return decryptVaultV1(vault, passphrase)
    }
    throw new Error('This vault format is not recognized by this app version')
}

export const VAULT_SECRET_TYPE_FILE = 'file'

let _rememberedPassphrase: string|null = null

@Injectable({ providedIn: 'root' })
export class VaultService {
    get ready$ (): Observable<boolean> { return this.ready }

    get contentChanged$ (): Observable<void> { return this.contentChanged }

    /** Emits after a v1 vault is successfully rewritten to v2 */
    get vaultUpgraded$ (): Observable<void> { return this.vaultUpgraded }

    store: StoredVault|null = null
    private ready = new AsyncSubject<boolean>()
    private contentChanged = new Subject<void>()
    private vaultUpgraded = new Subject<void>()

    private constructor (
        private zone: NgZone,
        private notifications: NotificationsService,
        private ngbModal: NgbModal,
    ) {
        this.getPassphrase = serializeFunction(this.getPassphrase.bind(this))
    }

    async setEnabled (enabled: boolean, passphrase?: string): Promise<void> {
        if (enabled) {
            if (!this.store) {
                await this.save(migrateVaultContent({}), passphrase)
            }
        } else {
            this.store = null
            this.contentChanged.next()
        }
    }

    isOpen (): boolean {
        return !!_rememberedPassphrase
    }

    forgetPassphrase (): void {
        _rememberedPassphrase = null
    }

    /** Decrypt without prompting, forgetting the remembered password, or showing an error. */
    async tryDecrypt (storage: StoredVault, passphrase: string): Promise<Vault|null> {
        try {
            return await wrapPromise(this.zone, decryptStoredVault(storage, passphrase))
        } catch {
            return null
        }
    }

    async decrypt (storage: StoredVault, passphrase?: string): Promise<Vault> {
        if (!passphrase) {
            passphrase = await this.getPassphrase()
        }
        try {
            const content = await wrapPromise(this.zone, decryptStoredVault(storage, passphrase))
            if (isStoredVaultV1(storage) && passphrase) {
                await this.maybeUpgradeVault(content, passphrase)
            }
            return content
        } catch (e) {
            this.forgetPassphrase()
            const msg = e?.message ?? e?.toString?.() ?? ''
            if (msg.includes('BAD_DECRYPT') || msg.includes('invalid') || msg.includes('not recognized')) {
                this.notifications.error(msg.includes('not recognized')
                    ? msg
                    : 'Incorrect passphrase or ciphertext is damaged')
            }
            throw e
        }
    }

    private async maybeUpgradeVault (content: Vault, passphrase: string): Promise<void> {
        if (!this.store || !isStoredVaultV1(this.store)) {
            return
        }
        const previous = this.store
        try {
            this.store = await wrapPromise(this.zone, encryptVaultV2(content, passphrase))
            this.vaultUpgraded.next()
            this.contentChanged.next()
        } catch {
            this.store = previous
        }
    }

    async load (passphrase?: string): Promise<Vault|null> {
        if (!this.store) {
            return null
        }
        return this.decrypt(this.store, passphrase)
    }

    async encrypt (vault: Vault, passphrase?: string): Promise<StoredVault|null> {
        const resolved = passphrase ?? await this.getPassphrase()
        // Keep the passphrase that actually encrypted this vault until the process exits.
        // A password change must replace a previously remembered passphrase.
        _rememberedPassphrase = resolved
        return wrapPromise(this.zone, encryptVaultV2(vault, resolved))
    }

    async save (vault: Vault, passphrase?: string): Promise<void> {
        await this.ready$.toPromise()
        this.store = await this.encrypt(vault, passphrase)
        this.contentChanged.next()
    }

    async verifyPassphrase (passphrase: string): Promise<boolean> {
        if (!this.store) {
            return false
        }
        try {
            await wrapPromise(this.zone, decryptStoredVault(this.store, passphrase))
            _rememberedPassphrase = passphrase
            if (isStoredVaultV1(this.store)) {
                const content = await decryptStoredVault(this.store, passphrase)
                await this.maybeUpgradeVault(content, passphrase)
            }
            return true
        } catch {
            return false
        }
    }

    getStoredVaultVersion (): number|null {
        return this.store?.version ?? null
    }

    async getPassphrase (): Promise<string> {
        if (!_rememberedPassphrase) {
            const modal = this.ngbModal.open(UnlockVaultModalComponent)
            const result = await modal.result.catch(() => null)
            if (!result?.passphrase) {
                throw new Error('Vault unlock cancelled')
            }
            const { passphrase } = result
            // Remember only for this process. Quitting Tabby asks again on the next launch.
            _rememberedPassphrase = passphrase
        }

        return _rememberedPassphrase!
    }

    async getSecret (type: string, key: VaultSecretKey): Promise<VaultSecret|null> {
        await this.ready$.toPromise()
        const vault = await this.load()
        if (!vault) {
            return null
        }
        let vaultSecret = vault.secrets.find(s => s.type === type && this.keyMatches(key, s))
        if (!vaultSecret) {
            key['host'] = ''
            vaultSecret = vault.secrets.find(s => s.type === type && this.keyMatches(key, s))
        }
        return vaultSecret ?? null
    }

    async addSecret (secret: VaultSecret): Promise<void> {
        await this.ready$.toPromise()
        const vault = await this.load()
        if (!vault) {
            return
        }
        vault.secrets = vault.secrets.filter(s => s.type !== secret.type || !this.keyMatches(secret.key, s))
        vault.secrets.push(secret)
        await this.save(vault)
    }

    async addSecrets (secrets: VaultSecret[]): Promise<void> {
        await this.ready$.toPromise()
        const vault = await this.load()
        if (!vault) {
            return
        }
        for (const secret of secrets) {
            vault.secrets = vault.secrets.filter(s => s.type !== secret.type || !this.keyMatches(secret.key, s))
            vault.secrets.push(secret)
        }
        await this.save(vault)
    }

    async updateSecret (secret: VaultSecret, update: VaultSecret): Promise<void> {
        await this.ready$.toPromise()
        const vault = await this.load()
        if (!vault) {
            return
        }
        const target = vault.secrets.find(s => s.type === secret.type && this.keyMatches(secret.key, s))
        if (!target) {
            return
        }
        Object.assign(target, update)
        await this.save(vault)
    }

    async removeSecret (type: string, key: VaultSecretKey): Promise<void> {
        await this.ready$.toPromise()
        const vault = await this.load()
        if (!vault) {
            return
        }
        vault.secrets = vault.secrets.filter(s => s.type !== type || !this.keyMatches(key, s))
        await this.save(vault)
    }

    private keyMatches (key: VaultSecretKey, secret: VaultSecret): boolean {
        return Object.keys(key).every(k => secret.key[k] === key[k])
    }

    setStore (store: StoredVault|null): void {
        this.store = store
        this.ready.next(true)
        this.ready.complete()
    }

    isEnabled (): boolean {
        return !!this.store
    }
}


@Injectable()
export class VaultFileProvider extends FileProvider {
    name = 'Vault'
    prefix = 'vault://'

    constructor (
        private vault: VaultService,
        private platform: PlatformService,
        private selector: SelectorService,
        private zone: NgZone,
    ) {
        super()
    }

    async isAvailable (): Promise<boolean> {
        return this.vault.isEnabled()
    }

    async selectAndStoreFile (description: string): Promise<string> {
        const vault = await this.vault.load()
        if (!vault) {
            throw new Error('Vault is locked')
        }
        const files = vault.secrets.filter(x => x.type === VAULT_SECRET_TYPE_FILE) as VaultFileSecret[]
        if (files.length) {
            const result = await this.selector.show<VaultFileSecret|null>('Select file', [
                {
                    name: 'Add a new file',
                    icon: 'fas fa-plus',
                    result: null,
                },
                ...files.map(f => ({
                    name: f.key.description,
                    icon: 'fas fa-file',
                    result: f,
                })),
            ]).catch(() => null)
            if (result) {
                return `${this.prefix}${result.key.id}`
            }
        }
        return this.addNewFile(description)
    }

    async addNewFile (description: string): Promise<string> {
        const transfers = await this.platform.startUpload()
        if (!transfers.length) {
            throw new Error('Nothing selected')
        }
        const transfer = transfers[0]
        const id = (await wrapPromise(this.zone, promisify(crypto.randomBytes)(32))).toString('hex')
        await this.vault.addSecret({
            type: VAULT_SECRET_TYPE_FILE,
            key: {
                id,
                description: `${description} (${transfer.getName()})`,
            },
            value: Buffer.from(await transfer.readAll()).toString('base64'),
        })
        return `${this.prefix}${id}`
    }

    async retrieveFile (key: string): Promise<Buffer> {
        if (!key.startsWith(this.prefix)) {
            throw new Error('Incorrect type')
        }
        const secret = await this.vault.getSecret(VAULT_SECRET_TYPE_FILE, { id: key.substring(this.prefix.length) })
        if (!secret) {
            throw new Error('Not found')
        }
        return Buffer.from(secret.value, 'base64')
    }
}

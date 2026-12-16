import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import { fileURLToPath } from 'url'
import * as yaml from 'js-yaml'
import { Injectable } from '@angular/core'
import { firstValueFrom } from 'rxjs'
import {
    AppService,
    ConfigService,
    PlatformService,
    TranslateService,
    VaultService,
    HostAppService,
    Platform,
    VAULT_SECRET_TYPE_FILE,
    PromptModalComponent,
    NotificationsService,
} from 'tabby-core'
import { inventoryKeytar, migrateKeytarToVault } from '../cloudDriveSync/keytarSecrets'
import {
    convertPpkToOpenSSH,
    convertPpkWithPassphraseCandidates,
    ppkHeaderRequiresPassphrase,
} from '../cloudDriveSync/ppkToOpenSSH'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { SetVaultPassphraseModalComponent } from '../components/setVaultPassphraseModal.component'

/** Matches tabby-ssh PasswordStorageService vault type for key passphrases. */
const VAULT_SECRET_TYPE_KEY_PASSPHRASE = 'ssh:key-passphrase'

interface OriginState {
    build?: string
    upgradeImportAnswered?: boolean
    upgradeImportChoice?: 'skip' | 'imported'
    vaultUpgradeNotified?: boolean
}

@Injectable({ providedIn: 'root' })
export class OriginUpgradeService {
    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private vault: VaultService,
        private translate: TranslateService,
        private hostApp: HostAppService,
        private ngbModal: NgbModal,
        private app: AppService,
        private notifications: NotificationsService,
    ) { }

    private originPath (): string {
        const configPath = this.platform.getConfigPath()
        const base = configPath ? path.dirname(configPath) : path.join(os.homedir(), 'tabby')
        return path.join(base, 'cloud-drive-sync', 'origin.json')
    }

    private officialConfigPath (): string {
        if (this.hostApp.platform === Platform.macOS) {
            return path.join(os.homedir(), 'Library', 'Application Support', 'tabby', 'config.yaml')
        }
        if (this.hostApp.platform === Platform.Linux) {
            const xdg = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config')
            return path.join(xdg, 'tabby', 'config.yaml')
        }
        return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'tabby', 'config.yaml')
    }

    private async readOrigin (): Promise<OriginState> {
        const file = this.originPath()
        if (!fsSync.existsSync(file)) {
            return {}
        }
        return JSON.parse(await fs.readFile(file, 'utf8'))
    }

    private async writeOrigin (state: OriginState): Promise<void> {
        const prev = await this.readOrigin()
        await fs.mkdir(path.dirname(this.originPath()), { recursive: true })
        await fs.writeFile(
            this.originPath(),
            JSON.stringify({ build: 'tabby-nc', ...prev, ...state }, null, 2),
            'utf8',
        )
    }

    async maybePromptOnStartup (): Promise<void> {
        await firstValueFrom(this.config.ready$)
        // Wait until the main window finished splash/bootstrap so the dialog is visible.
        await firstValueFrom(this.app.ready$)

        const origin = await this.readOrigin()
        if (origin.upgradeImportAnswered) {
            return
        }

        const scan = await this.scanOfficialSignals()
        if (!scan.shouldPrompt) {
            return
        }

        const keychainLabel = this.keychainLabel()
        const lines = [
            this.translate.instant('Official Tabby use was detected on this computer. Nothing has been written yet.'),
            '',
            this.translate.instant('Connections: {count}', { count: scan.connections }),
            scan.sshPasswordReadFailed
                ? this.translate.instant('SSH passwords in {keychain}: could not read', { keychain: keychainLabel })
                : this.translate.instant('SSH passwords in {keychain}: {count}', { keychain: keychainLabel, count: scan.sshPasswords }),
            scan.keyPassphraseReadFailed
                ? this.translate.instant('Private key passphrases in {keychain}: could not read', { keychain: keychainLabel })
                : this.translate.instant('Private key passphrases in {keychain}: {count}', { keychain: keychainLabel, count: scan.keyPassphrases }),
            this.translate.instant('Importable private key files: {count}', { count: scan.privateKeyFiles }),
            scan.hasVault
                ? this.translate.instant('Vault ciphertext in config: yes')
                : this.translate.instant('Vault ciphertext in config: no'),
            '',
            this.translate.instant('After import, these passwords and keys go into this build\'s vault. A second vault file is not created. The master password is never written to the sync folder or an export file.'),
        ]
        if (scan.hasVault) {
            lines.push(
                '',
                this.translate.instant('A vault already exists in config. Use the same master password to unlock, then add any remaining keychain entries.'),
            )
        }

        const result = await this.platform.showMessageBox({
            type: 'warning',
            message: this.translate.instant('Import passwords and keys from official Tabby into this build\'s vault?'),
            detail: lines.join('\n'),
            buttons: [
                this.translate.instant('Import into vault'),
                this.translate.instant('Don\'t import'),
            ],
            defaultId: 1,
            cancelId: 1,
        })

        if (result.response === 1) {
            await this.writeOrigin({ upgradeImportAnswered: true, upgradeImportChoice: 'skip' })
            return
        }

        const imported = await this.runImport(scan)
        if (!imported) {
            // Cancelled passphrase / unlock — same as "Don't import" per approval §2.9.
            await this.writeOrigin({ upgradeImportAnswered: true, upgradeImportChoice: 'skip' })
            return
        }
        await this.writeOrigin({ upgradeImportAnswered: true, upgradeImportChoice: 'imported' })
    }

    private keychainLabel (): string {
        if (this.hostApp.platform === Platform.macOS) {
            return this.translate.instant('Keychain')
        }
        if (this.hostApp.platform === Platform.Linux) {
            return this.translate.instant('system keyring')
        }
        return this.translate.instant('Windows Credential Manager')
    }

    private privateKeyPath (pk: unknown): string|null {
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
     * Migration must resolve that to a real filesystem path before existsSync/readFile.
     */
    private resolvePrivateKeyFsPath (raw: string): string|null {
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
        // Electron historically stripped only the "file://" prefix (breaks some URLs).
        if (raw.startsWith('file://')) {
            return raw.substring('file://'.length)
        }
        return raw
    }

    private isPuttyPrivateKey (contents: Buffer, fsPath: string): boolean {
        const head = contents.subarray(0, 80).toString('utf8')
        if (head.startsWith('PuTTY-User-Key-File-')) {
            return true
        }
        return fsPath.toLowerCase().endsWith('.ppk') && !/BEGIN [\w ]*PRIVATE KEY/.test(head)
    }

    private isOpenSSHOrPemPrivateKey (contents: Buffer): boolean {
        const head = contents.subarray(0, 200).toString('utf8')
        return /BEGIN [\w ]*PRIVATE KEY/.test(head) || head.includes('BEGIN OPENSSH PRIVATE KEY')
    }

    private countReadablePrivateKeyFiles (profiles: any[]): number {
        let count = 0
        const seen = new Set<string>()
        for (const profile of profiles) {
            if (profile.type !== 'ssh') {
                continue
            }
            for (const pk of profile.options?.privateKeys ?? []) {
                const id = this.privateKeyPath(pk)
                if (!id || id.startsWith('vault://')) {
                    continue
                }
                try {
                    const fsPath = this.resolvePrivateKeyFsPath(id)
                    if (!fsPath || seen.has(fsPath)) {
                        continue
                    }
                    seen.add(fsPath)
                    if (fsSync.existsSync(fsPath) && fsSync.statSync(fsPath).isFile()) {
                        count++
                    }
                } catch {
                    // skip unreadable
                }
            }
        }
        return count
    }

    private async scanOfficialSignals (): Promise<{
        shouldPrompt: boolean
        connections: number
        sshPasswords: number
        keyPassphrases: number
        privateKeyFiles: number
        sshPasswordReadFailed: boolean
        keyPassphraseReadFailed: boolean
        hasVault: boolean
        profiles: any[]
        externalConfig: any|null
        currentHasOwnData: boolean
    }> {
        const currentPath = this.platform.getConfigPath()
        let currentCfg: any = {}
        if (currentPath && fsSync.existsSync(currentPath)) {
            currentCfg = yaml.load(await fs.readFile(currentPath, 'utf8')) ?? {}
        }
        const officialPath = this.officialConfigPath()
        let externalCfg: any|null = null
        if (currentPath !== officialPath && fsSync.existsSync(officialPath)) {
            externalCfg = yaml.load(await fs.readFile(officialPath, 'utf8')) ?? {}
        }
        const profiles = [
            ...(currentCfg.profiles ?? []),
            ...(externalCfg?.profiles ?? []),
        ].filter((p, i, a) => a.findIndex(x => x.id === p.id) === i)
        const syncable = profiles.filter(p => ['ssh', 'telnet', 'serial'].includes(p.type))
        const hasVault = !!(currentCfg.vault || externalCfg?.vault)
        // Always inventory keytar for the prompt counts, even if a vault already exists.
        const inv = await inventoryKeytar(profiles, false)
        const privateKeyFiles = this.countReadablePrivateKeyFiles(profiles)
        const currentSyncable = (currentCfg.profiles ?? []).filter((p: any) => ['ssh', 'telnet', 'serial'].includes(p.type))
        const currentHasOwnData = currentSyncable.length > 0 || !!currentCfg.vault
        const shouldPrompt = syncable.length > 0 || hasVault || inv.sshPasswords > 0 || inv.keyPassphrases > 0 || privateKeyFiles > 0 || !!externalCfg
        return {
            shouldPrompt,
            connections: syncable.length,
            sshPasswords: inv.sshPasswords,
            keyPassphrases: inv.keyPassphrases,
            privateKeyFiles,
            sshPasswordReadFailed: inv.sshPasswordReadFailed,
            keyPassphraseReadFailed: inv.keyPassphraseReadFailed,
            hasVault,
            profiles,
            externalConfig: externalCfg,
            currentHasOwnData,
        }
    }

    private async runImport (scan: Awaited<ReturnType<typeof this.scanOfficialSignals>>): Promise<boolean> {
        // Both sides already have connection/vault data: do not silently merge.
        // Leave unanswered so the next launch can ask again; Config sync → Cloud folder sync
        // can still do a full YAML import with the three-button conflict UI.
        if (scan.externalConfig && scan.currentHasOwnData) {
            await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant('This build already has its own connections or vault, and an official Tabby config was also found in another folder.'),
                detail: this.translate.instant('Automatic import was skipped to avoid overwriting either side. Use Config sync → Cloud folder sync → Import config and passwords… to choose which full file to keep.'),
                buttons: [this.translate.instant('OK')],
            })
            return false
        }

        if (!this.vault.isEnabled()) {
            const modal = this.ngbModal.open(SetVaultPassphraseModalComponent)
            const passphrase = await modal.result.catch(() => null)
            if (!passphrase) {
                return false
            }
            await this.vault.setEnabled(true, passphrase)
        } else if (!this.vault.isOpen()) {
            try {
                await this.vault.getPassphrase()
            } catch {
                return false
            }
        }

        if (scan.externalConfig && !(this.config.store.profiles?.length)) {
            this.config.store.profiles ??= []
            for (const p of scan.externalConfig.profiles ?? []) {
                if (['ssh', 'telnet', 'serial'].includes(p.type)) {
                    this.config.store.profiles.push(p)
                }
            }
            if (scan.externalConfig.vault) {
                this.config.store.vault = scan.externalConfig.vault
                this.vault.setStore(scan.externalConfig.vault)
            }
            await this.config.save()
        }

        await migrateKeytarToVault(this.config.store.profiles ?? [], this.vault)
        await this.migratePrivateKeyFilesToVault(this.config.store.profiles ?? [])
        await this.config.save()
        return true
    }

    private async lookupStoredKeyPassphrase (keyId: string): Promise<string|null> {
        try {
            const secret = await this.vault.getSecret(VAULT_SECRET_TYPE_KEY_PASSPHRASE, { hash: keyId })
            return secret?.value ?? null
        } catch {
            return null
        }
    }

    /**
     * At most one passphrase prompt for the whole migration batch.
     * Returns null if the user cancels or a prompt was already declined.
     */
    private async promptPpkPassphraseOnce (
        display: string,
        state: { prompted: boolean, declined: boolean, value: string|null },
    ): Promise<string|null> {
        if (state.value) {
            return state.value
        }
        if (state.declined || state.prompted) {
            return null
        }
        state.prompted = true
        const modal = this.ngbModal.open(PromptModalComponent)
        modal.componentInstance.password = true
        modal.componentInstance.prompt = this.translate.instant(
            'Passphrase for PuTTY key ({name})',
            { name: path.basename(display) },
        )
        const result = await modal.result.catch(() => null)
        const value = result?.value
        if (!value) {
            state.declined = true
            return null
        }
        state.value = value
        return value
    }

    private async storePrivateKeyInVault (
        pemOrOpenSSH: Buffer|string,
        description: string,
    ): Promise<string> {
        const fileId = crypto.randomBytes(32).toString('hex')
        const value = typeof pemOrOpenSSH === 'string'
            ? Buffer.from(pemOrOpenSSH, 'utf8').toString('base64')
            : pemOrOpenSSH.toString('base64')
        await this.vault.addSecret({
            type: VAULT_SECRET_TYPE_FILE,
            key: {
                id: fileId,
                description,
            },
            value,
        })
        return `vault://${fileId}`
    }

    private async convertPuttyKeyForVault (
        contents: Buffer,
        keyId: string,
        display: string,
        passphraseState: { prompted: boolean, declined: boolean, value: string|null },
    ): Promise<{ vaultRef: string }|{ skip: 'passphrase'|'error', detail?: string }> {
        const text = contents.toString('utf8')
        const stored = await this.lookupStoredKeyPassphrase(keyId)

        // Prefer zero intervention: try empty (and any known stored passphrase) first.
        let converted = await convertPpkWithPassphraseCandidates(text, ['', stored, passphraseState.value])
        if (converted.ok) {
            const vaultRef = await this.storePrivateKeyInVault(converted.privateKey, path.basename(display))
            return { vaultRef }
        }

        const needsPassphrase =
            converted.reason === 'passphrase_required' ||
            converted.reason === 'wrong_passphrase' ||
            ppkHeaderRequiresPassphrase(contents)

        if (!needsPassphrase) {
            return { skip: 'error', detail: converted.message }
        }

        const prompted = await this.promptPpkPassphraseOnce(display, passphraseState)
        if (!prompted) {
            return { skip: 'passphrase' }
        }

        converted = await convertPpkToOpenSSH(text, prompted)
        if (converted.ok) {
            const vaultRef = await this.storePrivateKeyInVault(converted.privateKey, path.basename(display))
            return { vaultRef }
        }

        if (converted.reason === 'passphrase_required' || converted.reason === 'wrong_passphrase') {
            return { skip: 'passphrase' }
        }
        return { skip: 'error', detail: converted.message }
    }

    private async migratePrivateKeyFilesToVault (profiles: any[]): Promise<void> {
        if (!this.vault.isEnabled()) {
            return
        }
        // fsPath -> vault:// id after a successful import (dedupe across profiles)
        const imported = new Map<string, string>()
        const skippedMissing: string[] = []
        const skippedOther: string[] = []
        const skippedPassphrase: string[] = []
        const noteSkip = (list: string[], label: string) => {
            if (!list.includes(label)) {
                list.push(label)
            }
        }
        const passphraseState = { prompted: false, declined: false, value: null as string|null }

        for (const profile of profiles) {
            if (profile.type !== 'ssh' || !Array.isArray(profile.options?.privateKeys)) {
                continue
            }
            const next: string[] = []
            for (const pk of profile.options.privateKeys) {
                const id = this.privateKeyPath(pk)
                if (!id) {
                    continue
                }
                if (id.startsWith('vault://')) {
                    next.push(id)
                    continue
                }

                const fsPath = this.resolvePrivateKeyFsPath(id)
                const display = fsPath ?? id
                if (!fsPath) {
                    noteSkip(skippedOther, display)
                    next.push(id)
                    continue
                }
                if (imported.has(fsPath)) {
                    next.push(imported.get(fsPath)!)
                    continue
                }

                try {
                    if (!fsSync.existsSync(fsPath) || !fsSync.statSync(fsPath).isFile()) {
                        noteSkip(skippedMissing, display)
                        next.push(id)
                        continue
                    }
                    const contents = await fs.readFile(fsPath)
                    if (this.isPuttyPrivateKey(contents, fsPath)) {
                        const converted = await this.convertPuttyKeyForVault(
                            contents,
                            id,
                            display,
                            passphraseState,
                        )
                        if ('vaultRef' in converted) {
                            imported.set(fsPath, converted.vaultRef)
                            next.push(converted.vaultRef)
                            continue
                        }
                        if (converted.skip === 'passphrase') {
                            noteSkip(skippedPassphrase, display)
                        } else {
                            noteSkip(skippedOther, display)
                        }
                        next.push(id)
                        continue
                    }
                    if (!this.isOpenSSHOrPemPrivateKey(contents)) {
                        noteSkip(skippedOther, display)
                        next.push(id)
                        continue
                    }
                    const vaultRef = await this.storePrivateKeyInVault(contents, path.basename(fsPath))
                    imported.set(fsPath, vaultRef)
                    next.push(vaultRef)
                } catch {
                    noteSkip(skippedOther, display)
                    next.push(id)
                }
            }
            profile.options.privateKeys = next
        }

        if (skippedPassphrase.length) {
            const names = skippedPassphrase.map(p => path.basename(p)).join(', ')
            this.notifications.error(
                this.translate.instant('Encrypted PuTTY key needs a passphrase'),
                this.translate.instant(
                    'Could not import {names} into the vault without the key passphrase. The file path was left unchanged.',
                    { names },
                ),
            )
        }

        if (skippedMissing.length || skippedOther.length) {
            const lines: string[] = [
                this.translate.instant('Those keys stay as file paths for now. Cloud sync will not carry their file contents until they are in the vault.'),
                '',
            ]
            if (skippedMissing.length) {
                lines.push(this.translate.instant('File missing or not readable on this computer (path may be from another PC, or Dropbox has not downloaded it yet):'))
                for (const p of skippedMissing) {
                    lines.push(`  • ${p}`)
                }
                lines.push('')
            }
            if (skippedOther.length) {
                lines.push(this.translate.instant('Could not import (unknown format, conversion error, or read error):'))
                for (const p of skippedOther) {
                    lines.push(`  • ${p}`)
                }
            }
            await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant('Some private keys were not copied into the vault'),
                detail: lines.join('\n').trim(),
                buttons: [this.translate.instant('OK')],
            })
        }
    }

    async maybeNotifyVaultUpgrade (_origin: OriginState): Promise<void> {
        const o = await this.readOrigin()
        if (o.vaultUpgradeNotified) {
            return
        }
        await this.platform.showMessageBox({
            type: 'warning',
            message: this.translate.instant('The vault now uses stronger encryption. Your master password is unchanged. Official Tabby cannot open this ciphertext.'),
            buttons: [this.translate.instant('OK')],
        })
        await this.writeOrigin({ vaultUpgradeNotified: true })
    }
}

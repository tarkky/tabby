import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as yaml from 'js-yaml'
import { Injectable } from '@angular/core'
import { lastValueFrom } from 'rxjs'
import { ConfigService, PlatformService, TranslateService, VaultService, HostAppService, Platform } from 'tabby-core'
import { inventoryKeytar, migrateKeytarToVault } from '../cloudDriveSync/keytarSecrets'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { SetVaultPassphraseModalComponent } from '../components/setVaultPassphraseModal.component'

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
            const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
            return path.join(xdg, 'tabby', 'config.yaml')
        }
        return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'tabby', 'config.yaml')
    }

    private async readOrigin (): Promise<OriginState> {
        const file = this.originPath()
        if (!fsSync.existsSync(file)) {
            return {}
        }
        return JSON.parse(await fs.readFile(file, 'utf8'))
    }

    private async writeOrigin (state: OriginState): Promise<void> {
        await fs.mkdir(path.dirname(this.originPath()), { recursive: true })
        await fs.writeFile(this.originPath(), JSON.stringify({ build: 'tabby-nc', ...state }, null, 2), 'utf8')
    }

    async maybePromptOnStartup (): Promise<void> {
        await lastValueFrom(this.config.ready$)
        const origin = await this.readOrigin()
        if (origin.upgradeImportAnswered) {
            await this.maybeNotifyVaultUpgrade(origin)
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
            this.translate.instant('Vault ciphertext in config: {value}', { value: scan.hasVault ? this.translate.instant('yes') : this.translate.instant('no') }),
        ]
        if (scan.hasVault) {
            lines.push(this.translate.instant('A vault already exists in config. Use the same master password to unlock, then add any remaining keychain entries.'))
        }

        const result = await this.platform.showMessageBox({
            type: 'question',
            title: this.translate.instant('Import passwords and keys from official Tabby into this build\'s vault?'),
            message: lines.join('\n'),
            buttons: [
                this.translate.instant('Import into vault'),
                this.translate.instant('Not now'),
            ],
            defaultId: 1,
            cancelId: 1,
        })

        if (result.response === 1) {
            await this.writeOrigin({ upgradeImportAnswered: true, upgradeImportChoice: 'skip' })
            return
        }

        await this.runImport(scan)
        await this.writeOrigin({ upgradeImportAnswered: true, upgradeImportChoice: 'imported' })
        await this.maybeNotifyVaultUpgrade(await this.readOrigin())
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

    private async scanOfficialSignals (): Promise<{
        shouldPrompt: boolean
        connections: number
        sshPasswords: number
        keyPassphrases: number
        sshPasswordReadFailed: boolean
        keyPassphraseReadFailed: boolean
        hasVault: boolean
        profiles: any[]
        externalConfig: any|null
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
        const inv = await inventoryKeytar(profiles, this.vault.isEnabled())
        const shouldPrompt = syncable.length > 0 || hasVault || inv.sshPasswords > 0 || inv.keyPassphrases > 0 || !!externalCfg
        return {
            shouldPrompt,
            connections: syncable.length,
            sshPasswords: inv.sshPasswords,
            keyPassphrases: inv.keyPassphrases,
            sshPasswordReadFailed: inv.sshPasswordReadFailed,
            keyPassphraseReadFailed: inv.keyPassphraseReadFailed,
            hasVault,
            profiles,
            externalConfig: externalCfg,
        }
    }

    private async runImport (scan: Awaited<ReturnType<typeof this.scanOfficialSignals>>): Promise<void> {
        if (!this.vault.isEnabled()) {
            const modal = this.ngbModal.open(SetVaultPassphraseModalComponent)
            const passphrase = await modal.result.catch(() => null)
            if (!passphrase) {
                return
            }
            await this.vault.setEnabled(true, passphrase)
        } else if (!this.vault.isOpen()) {
            try {
                await this.vault.getPassphrase()
            } catch {
                return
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
    }

    async maybeNotifyVaultUpgrade (_origin: OriginState): Promise<void> {
        const o = await this.readOrigin()
        if (o.vaultUpgradeNotified) {
            return
        }
        await this.platform.showMessageBox({
            type: 'info',
            message: this.translate.instant('The vault now uses stronger encryption. Your master password is unchanged. Official Tabby cannot open this ciphertext.'),
            buttons: [this.translate.instant('OK')],
        })
        await this.writeOrigin({ ...o, vaultUpgradeNotified: true })
    }
}
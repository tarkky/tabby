/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component } from '@angular/core'
import { spawn } from 'child_process'
import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import {
    BaseComponent,
    ConfigService,
    PlatformService,
    TranslateService,
    VaultService,
    HostAppService,
    Platform,
    NotificationsService,
} from 'tabby-core'
import { DriveSyncService, DriveSyncStatus } from '../services/driveSync.service'
import { SetVaultPassphraseModalComponent } from './setVaultPassphraseModal.component'
import { isDriveRootPath } from '../cloudDriveSync/syncState'
import { inventoryKeytar, keytarHasMigratableSecrets, migrateKeytarToVault } from '../cloudDriveSync/keytarSecrets'

@Component({
    selector: 'cloud-drive-sync-settings-tab',
    templateUrl: './cloudDriveSyncSettingsTab.component.pug',
})
export class CloudDriveSyncSettingsTabComponent extends BaseComponent {
    folderWarning: string|null = null
    keytarInventoryPending = false

    constructor (
        public config: ConfigService,
        public platform: PlatformService,
        public driveSync: DriveSyncService,
        public vault: VaultService,
        private hostApp: HostAppService,
        private ngbModal: NgbModal,
        private notifications: NotificationsService,
        private translate: TranslateService,
    ) {
        super()
    }

    async ngOnInit (): Promise<void> {
        await this.refreshKeytarHint()
    }

    get keychainLabel (): string {
        if (this.hostApp.platform === Platform.macOS) {
            return this.translate.instant('Keychain')
        }
        if (this.hostApp.platform === Platform.Linux) {
            return this.translate.instant('system keyring')
        }
        return this.translate.instant('Windows Credential Manager')
    }

    get fileManagerLabel (): string {
        if (this.hostApp.platform === Platform.macOS) {
            return this.translate.instant('Finder')
        }
        if (this.hostApp.platform === Platform.Linux) {
            return this.translate.instant('file manager')
        }
        return this.translate.instant('File Explorer')
    }

    /** Full button caption so the label is one translation unit (avoids "Open in Ex…" truncation). */
    get openFolderButtonLabel (): string {
        return this.translate.instant('Open in {app}', { app: this.fileManagerLabel })
    }

    statusLabel (status: DriveSyncStatus): string {
        const map: Record<DriveSyncStatus, string> = {
            disabled: this.translate.instant('Not enabled'),
            watching: this.translate.instant('Watching sync folder'),
            waiting_download: this.translate.instant('Waiting for cloud download'),
            folder_missing: this.translate.instant('Sync folder not found'),
            conflict: this.translate.instant('Conflict — choose the listed items'),
            needs_unlock: this.translate.instant('Unlock the vault to finish syncing passwords'),
            aligned: this.translate.instant('Aligned with sync folder'),
            write_failed: this.translate.instant('Write failed'),
        }
        return map[status]
    }

    canEnable (): boolean {
        return !!this.config.store.cloudDriveSync.folderPath && this.vault.isEnabled()
    }

    canExport (): boolean {
        return this.vault.isEnabled()
    }

    async pickFolder (): Promise<void> {
        const picked = await this.platform.pickDirectory(
            this.translate.instant('Select a folder that is already synced by your cloud drive'),
            this.translate.instant('Use this folder'),
        )
        if (!picked) {
            return
        }
        if (isDriveRootPath(picked)) {
            this.notifications.error(this.translate.instant('Choose a dedicated subfolder, not the whole drive.'))
            return
        }
        const configPath = this.platform.getConfigPath()
        if (configPath && path.resolve(path.dirname(configPath)) === path.resolve(picked)) {
            this.notifications.error(this.translate.instant('This folder is Tabby\'s config directory. Choose another cloud folder.'))
            return
        }
        this.config.store.cloudDriveSync.folderPath = picked
        this.folderWarning = null
        if (picked.split(path.sep).length <= 3) {
            this.folderWarning = this.translate.instant('A dedicated subfolder (for example OneDrive\\Apps\\Tabby-nc) is safer. Only a sync subfolder will be used.')
        }
        await this.config.save()
        await this.driveSync.onFolderPathChanged()
    }

    async openInFileManager (): Promise<void> {
        const folder = this.config.store.cloudDriveSync.folderPath
        if (!folder) {
            this.notifications.error(this.translate.instant('No folder selected yet'))
            return
        }

        const resolvedFolder = path.resolve(folder)
        if (!fsSync.existsSync(resolvedFolder)) {
            this.notifications.error(this.translate.instant('Could not open folder: {path}', { path: resolvedFolder }))
            return
        }

        // Prefer sync/ under the selected folder; create it so Explorer always has a real directory.
        let target = resolvedFolder
        const syncDir = this.driveSync.getSyncDir()
        if (syncDir) {
            try {
                await fs.mkdir(syncDir, { recursive: true })
                target = path.resolve(syncDir)
            } catch (err) {
                this.notifications.error(this.translate.instant(
                    'Could not create sync folder: {error}',
                    { error: err instanceof Error ? err.message : String(err) },
                ))
                return
            }
        }

        if (this.hostApp.platform === Platform.Windows) {
            // Prefer `cmd /c start` so Explorer is activated in front of Tabby.
            // Plain shell.openPath / explorer.exe often leave the window behind the focused app.
            try {
                await this.openFolderInWindowsExplorer(target)
                return
            } catch (explorerErr) {
                this.notifications.error(this.translate.instant(
                    'Could not open folder: {error}',
                    { error: explorerErr instanceof Error ? explorerErr.message : String(explorerErr) },
                ))
                return
            }
        }

        try {
            await this.platform.openPath(target)
        } catch (err) {
            this.notifications.error(this.translate.instant(
                'Could not open folder: {error}',
                { error: err instanceof Error ? err.message : String(err) },
            ))
        }
    }

    /** Open a folder in Explorer and bring that window to the foreground. */
    private openFolderInWindowsExplorer (target: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const child = spawn('cmd.exe', ['/c', 'start', '', 'explorer.exe', target], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            })
            child.once('error', reject)
            // `start` returns quickly; unref so we don't keep the renderer waiting on Explorer.
            child.unref()
            // Give the new Explorer window a moment to activate above Tabby.
            setTimeout(() => resolve(), 150)
        })
    }

    async toggleEnabled (enabled: boolean): Promise<void> {
        if (enabled) {
            if (!await this.ensureVaultGate()) {
                this.config.store.cloudDriveSync.enabled = false
                return
            }
            if (!await this.maybeKeytarPrompt()) {
                if (!this.config.store.cloudDriveSync.keytarPromptAnswered) {
                    return
                }
            }
        }
        await this.driveSync.setEnabled(enabled)
    }

    private async ensureVaultGate (): Promise<boolean> {
        if (this.vault.isEnabled()) {
            return true
        }
        return false
    }

    async setupVault (): Promise<void> {
        const modal = this.ngbModal.open(SetVaultPassphraseModalComponent)
        const passphrase = await modal.result.catch(() => null)
        if (passphrase) {
            await this.vault.setEnabled(true, passphrase)
        }
    }

    async unlockVault (): Promise<void> {
        try {
            await this.vault.getPassphrase()
        } catch {
            this.notifications.error(this.translate.instant('Incorrect master password'))
        }
    }

    async maybeKeytarPrompt (): Promise<boolean> {
        if (this.config.store.cloudDriveSync.keytarPromptAnswered || !this.vault.isEnabled()) {
            return true
        }
        const inv = await inventoryKeytar(this.config.store.profiles ?? [], false)
        if (!keytarHasMigratableSecrets(inv)) {
            return true
        }
        const result = await this.platform.showMessageBox({
            type: 'warning',
            message: this.translate.instant('Move SSH passwords from {keychain} into the vault?', { keychain: this.keychainLabel }) + '\n' + this.translate.instant(
                'SSH passwords and private keys still in {keychain} cannot be synced or exported.\n' +
                'After moving them into the vault they travel in the same file as your connections.\n' +
                'Your master password is never written to disk.',
                { keychain: this.keychainLabel },
            ),
            buttons: [
                this.translate.instant('Move into vault'),
                this.translate.instant('Not now'),
            ],
            defaultId: 1,
            cancelId: 1,
        })
        this.config.store.cloudDriveSync.keytarPromptAnswered = true
        if (result.response === 0) {
            await migrateKeytarToVault(this.config.store.profiles ?? [], this.vault)
        }
        await this.config.save()
        await this.refreshKeytarHint()
        return true
    }

    async migrateKeytarManual (): Promise<void> {
        await this.maybeKeytarPrompt()
    }

    async refreshKeytarHint (): Promise<void> {
        const inv = await inventoryKeytar(this.config.store.profiles ?? [], this.vault.isEnabled())
        this.keytarInventoryPending = keytarHasMigratableSecrets(inv)
    }

    async exportPack (): Promise<void> {
        if (!this.canExport()) {
            this.notifications.error(this.translate.instant('Set a vault master password first.'))
            return
        }
        try {
            await this.maybeKeytarPrompt()
        } catch (err) {
            console.warn('[cloud-drive-sync] keytar prompt failed', err)
        }
        try {
            const wrote = await this.driveSync.exportToFile()
            if (wrote) {
                this.notifications.notice(this.translate.instant('Export finished'))
            }
        } catch (err) {
            this.notifications.error(
                this.translate.instant('Export failed'),
                err instanceof Error ? err.message : String(err),
            )
        }
    }

    async importPack (): Promise<void> {
        try {
            await this.driveSync.importFromFile()
        } catch (err) {
            this.notifications.error(
                this.translate.instant('Import failed'),
                err instanceof Error ? err.message : String(err),
            )
        }
    }

    async checkNow (): Promise<void> {
        await this.driveSync.checkNow()
        const label = this.statusLabel(this.driveSync.status)
        if (this.driveSync.status === 'write_failed' || this.driveSync.status === 'folder_missing') {
            this.notifications.error(
                label,
                this.driveSync.lastError ?? this.translate.instant('Could not write the sync pack.'),
            )
        } else if (this.driveSync.status === 'aligned') {
            this.notifications.notice(label)
        } else {
            this.notifications.info(label, this.driveSync.lastError ?? undefined)
        }
    }

    onDeviceNameChange (): void {
        this.config.save()
    }
}

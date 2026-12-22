import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import { Injectable, NgZone } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { Subscription, lastValueFrom } from 'rxjs'
import { ConfigService, PlatformService, TranslateService, VaultService, isStoredVaultV1 } from 'tabby-core'
import {
    applySyncBodyToLocal,
    buildSyncBody,
    contentHash,
    isManifestWriter,
    mayRepublishTornPack,
    packHashesMatch,
    parseSyncBody,
    serializeSyncBody,
    syncBodiesEqual,
} from '../cloudDriveSync/syncState'
import {
    VaultSecretLike,
    applyConflictChoices,
    describeAlignmentDiff,
    emptyFolderDecision,
    firstAlignNeedsAsk,
    folderChangedSince,
    formatAlignmentDiff,
    isConflictCopyName,
    itemsEqual,
    folderPackAlreadyHasBody,
    mayWriteWhileConflictPending,
    mergeAllowedForPack,
    mergeNeedsUnlock,
    mergeSyncBodies,
    secretListsEqual,
    shouldPublishMergedBody,
    syncBodyLooksComplete,
    tornRewriteClaimAllowed,
    vaultCiphertextForMergedSecrets,
} from '../cloudDriveSync/syncMerge'
import { SyncConflictModalComponent } from '../components/syncConflictModal.component'

export type DriveSyncStatus =
    | 'disabled'
    | 'watching'
    | 'waiting_download'
    | 'folder_missing'
    | 'conflict'
    | 'needs_unlock'
    | 'aligned'
    | 'write_failed'

interface DeviceState {
    deviceId: string
    deviceName: string
    baseRevision: number|null
    baseHash: string|null
    /** Last folderPath this baseline applies to; changing folder reseeds an empty sync/. */
    syncedFolderPath?: string|null
}

interface SyncManifest {
    schemaVersion: number
    revision: number
    contentHash: string
    baseRevision: number|null
    baseHash: string|null
    updatedAt: string
    deviceId: string
    deviceName: string
    vaultMode: 'secrets'
    vaultVersion: number|null
}

interface PackSnapshot {
    manifest: SyncManifest
    stateYaml: string
    body: Record<string, any>
}

@Injectable({ providedIn: 'root' })
export class DriveSyncService {
    status: DriveSyncStatus = 'disabled'
    lastAlignedDisplay: string|null = null
    /** Last write/IO error message for the Status row (cleared on success). */
    lastError: string|null = null
    private conflictPending = false
    /** True while a native conflict/first-align dialog is open — blocks re-entry. */
    private conflictDialogOpen = false
    /** Serialize runCycle so watcher + poll + focus + startMonitoring cannot race. */
    private cycleInFlight: Promise<void>|null = null
    private cycleRerun = false
    private cycleRerunFromSave = false
    private watchDebounce: ReturnType<typeof setTimeout>|null = null
    private pollTimer: ReturnType<typeof setInterval>|null = null
    private retryTimer: ReturnType<typeof setTimeout>|null = null
    /** One waiting_download retry chain at a time — extra scheduleRetry calls must not stack. */
    private retryChainActive = false
    private watcher: fsSync.FSWatcher|null = null
    private pendingWriteTimer: ReturnType<typeof setTimeout>|null = null
    private subs: Subscription[] = []
    private initDone = false
    /** First time this process saw a torn manifest/state pair. */
    private tornMismatchSince: number|null = null
    private lastTornRepublishAt = 0
    /** Check now waits briefly, then a fuller local config may republish. */
    private checkNowRecover = false
    private ancestorBody: Record<string, any>|null = null
    private emptyFolderPrompted = false

    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private vault: VaultService,
        private translate: TranslateService,
        private zone: NgZone,
        private ngbModal: NgbModal,
    ) { }

    init (): void {
        if (this.initDone) {
            return
        }
        this.initDone = true
        this.subs.push(
            this.config.afterLocalSave$.subscribe(() => this.scheduleWrite()),
        )
        void lastValueFrom(this.config.ready$).then(() => this.onConfigReady())
    }

    private async onConfigReady (): Promise<void> {
        this.ensureDeviceNameDefault()
        await this.loadDeviceState()
        if (this.config.store.cloudDriveSync?.enabled) {
            await this.startMonitoring()
        } else {
            this.status = 'disabled'
        }
    }

    private ensureDeviceNameDefault (): void {
        if (!this.config.store.cloudDriveSync.deviceName) {
            this.config.store.cloudDriveSync.deviceName = os.hostname()
        }
    }

    getSyncDir (): string|null {
        const folder = this.config.store.cloudDriveSync?.folderPath
        if (!folder) {
            return null
        }
        return path.join(folder, 'sync')
    }

    private getDeviceDir (): string {
        const configPath = this.platform.getConfigPath()
        if (!configPath) {
            return path.join(os.homedir(), 'cloud-drive-sync')
        }
        return path.join(path.dirname(configPath), 'cloud-drive-sync')
    }

    private deviceFilePath (): string {
        return path.join(this.getDeviceDir(), 'device.json')
    }

    private ancestorFilePath (): string {
        return path.join(this.getDeviceDir(), 'ancestor.v1.yaml')
    }

    private deviceState: DeviceState = {
        deviceId: '',
        deviceName: '',
        baseRevision: null,
        baseHash: null,
    }

    private async loadDeviceState (): Promise<void> {
        const file = this.deviceFilePath()
        await fs.mkdir(path.dirname(file), { recursive: true })
        if (fsSync.existsSync(file)) {
            this.deviceState = JSON.parse(await fs.readFile(file, 'utf8'))
        } else {
            this.deviceState = {
                deviceId: this.deviceState.deviceId || '',
                deviceName: this.deviceState.deviceName || '',
                baseRevision: null,
                baseHash: null,
                syncedFolderPath: null,
            }
        }
        if (!this.deviceState.deviceId) {
            this.deviceState.deviceId = crypto.randomUUID()
        }
        this.deviceState.deviceName = this.config.store.cloudDriveSync.deviceName || os.hostname()
        const folderChanged = this.reconcileFolderBaseline()
        if (folderChanged) {
            await this.dropAncestor()
        } else {
            await this.loadAncestor()
        }
        await this.persistDeviceState()
    }

    /**
     * If the user picks a different sync root, clear the revision baseline so the
     * next cycle treats this computer as not yet aligned with the new folder.
     */
    private reconcileFolderBaseline (): boolean {
        const folder = this.config.store.cloudDriveSync?.folderPath ?? null
        const prev = this.deviceState.syncedFolderPath ?? null
        let changed = false
        if (folder && prev && path.resolve(folder) !== path.resolve(prev)) {
            this.deviceState.baseRevision = null
            this.deviceState.baseHash = null
            changed = true
        }
        if (folder) {
            this.deviceState.syncedFolderPath = folder
        }
        return changed
    }

    /** Call after the settings UI changes folderPath. */
    async onFolderPathChanged (): Promise<void> {
        const changed = this.reconcileFolderBaseline()
        if (changed) {
            await this.dropAncestor()
        }
        await this.persistDeviceState()
        if (this.config.store.cloudDriveSync.enabled) {
            await this.runCycle()
        }
    }

    private async persistDeviceState (): Promise<void> {
        await fs.writeFile(this.deviceFilePath(), JSON.stringify(this.deviceState, null, 2), 'utf8')
    }

    private async loadAncestor (): Promise<void> {
        const file = this.ancestorFilePath()
        if (!fsSync.existsSync(file)) {
            this.ancestorBody = null
            return
        }
        try {
            this.ancestorBody = parseSyncBody(await fs.readFile(file, 'utf8'))
        } catch {
            this.ancestorBody = null
        }
    }

    private async saveAncestor (body: Record<string, any>): Promise<void> {
        await fs.mkdir(this.getDeviceDir(), { recursive: true })
        await fs.writeFile(this.ancestorFilePath(), serializeSyncBody(body), 'utf8')
        this.ancestorBody = body
    }

    private async dropAncestor (): Promise<void> {
        this.ancestorBody = null
        try {
            await fs.unlink(this.ancestorFilePath())
        } catch {
            // already absent
        }
    }

    async setEnabled (enabled: boolean): Promise<void> {
        this.config.store.cloudDriveSync.enabled = enabled
        await this.config.save()
        if (enabled) {
            await this.loadDeviceState()
            await this.startMonitoring()
        } else {
            this.stopMonitoring()
            this.status = 'disabled'
        }
    }

    async startMonitoring (): Promise<void> {
        this.stopMonitoring()
        if (!this.config.store.cloudDriveSync.enabled) {
            this.status = 'disabled'
            return
        }
        const syncDir = this.getSyncDir()
        if (!syncDir) {
            this.status = 'disabled'
            return
        }
        this.status = 'watching'
        try {
            this.watcher = fsSync.watch(syncDir, { persistent: true }, () => {
                this.zone.run(() => this.onFsEvent())
            })
        } catch {
            // folder may not exist yet
        }
        this.pollTimer = setInterval(() => this.zone.run(() => {
            void this.runCycle()
        }), 20000)
        await this.runCycle()
    }

    stopMonitoring (): void {
        this.watcher?.close()
        this.watcher = null
        if (this.pollTimer) {
            clearInterval(this.pollTimer)
            this.pollTimer = null
        }
        if (this.watchDebounce) {
            clearTimeout(this.watchDebounce)
            this.watchDebounce = null
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer)
            this.retryTimer = null
        }
        this.retryChainActive = false
    }

    onWindowFocused (): void {
        if (this.config.store.cloudDriveSync.enabled) {
            this.runCycle()
        }
    }

    async checkNow (): Promise<void> {
        await this.loadDeviceState()
        if (!this.config.store.cloudDriveSync?.enabled) {
            this.status = 'disabled'
            return
        }
        const folder = this.config.store.cloudDriveSync.folderPath
        if (!folder || !fsSync.existsSync(folder)) {
            this.status = 'folder_missing'
            this.lastError = folder ? `Missing folder: ${folder}` : 'No folder selected'
            return
        }
        const syncDir = this.getSyncDir()!
        try {
            await fs.mkdir(syncDir, { recursive: true })
        } catch (err) {
            this.status = 'write_failed'
            this.lastError = err instanceof Error ? err.message : String(err)
            console.error('[cloud-drive-sync] mkdir sync/ failed', err)
            return
        }
        if (this.syncPackAbsent(syncDir)) {
            await this.handleEmptyFolder(true)
            return
        }
        if (this.conflictPending && !this.conflictDialogOpen) {
            this.conflictPending = false
        }
        this.checkNowRecover = true
        try {
            await this.runCycle()
        } finally {
            this.checkNowRecover = false
        }
    }

    private syncPackAbsent (syncDir: string): boolean {
        return !fsSync.existsSync(path.join(syncDir, 'manifest.json'))
            && !fsSync.existsSync(path.join(syncDir, 'state.v1.yaml'))
    }

    private async handleEmptyFolder (fromCheckNow: boolean): Promise<void> {
        const previouslyAligned = this.deviceState.baseRevision !== null
        if (emptyFolderDecision(previouslyAligned, false) === 'wait') {
            this.status = 'waiting_download'
            this.lastError = 'The sync folder looks empty. Tabby is waiting in case the cloud drive is still downloading.'
            if (fromCheckNow && !this.emptyFolderPrompted) {
                this.emptyFolderPrompted = true
                const result = await this.platform.showMessageBox({
                    type: 'warning',
                    message: this.translate.instant(
                        'The sync folder looks empty. This computer already synced with it before, so Tabby will wait.\n' +
                        'Write this computer as the first copy only if this is a new empty folder.',
                    ),
                    buttons: [
                        this.translate.instant('Wait'),
                        this.translate.instant('Write this computer as the first copy'),
                    ],
                    defaultId: 0,
                    cancelId: 0,
                })
                if (result.response === 1 && this.syncPackAbsent(this.getSyncDir()!)) {
                    await this.writeSyncPackage(1, null, this.localBody())
                }
            }
            this.scheduleRetry()
            return
        }
        this.emptyFolderPrompted = false
        await this.writeSyncPackage(1, null, this.localBody())
    }

    private onFsEvent (): void {
        if (this.watchDebounce) {
            clearTimeout(this.watchDebounce)
        }
        this.watchDebounce = setTimeout(() => this.zone.run(() => this.runCycle()), 800)
    }

    private scheduleWrite (): void {
        if (!this.config.store.cloudDriveSync.enabled || this.conflictPending) {
            return
        }
        if (this.pendingWriteTimer) {
            clearTimeout(this.pendingWriteTimer)
        }
        this.pendingWriteTimer = setTimeout(() => this.zone.run(() => this.runCycle(true)), 1000)
    }

    private localBody (): Record<string, any> {
        const plain = typeof (this.config as any).getPlainStore === 'function'
            ? (this.config as any).getPlainStore()
            : JSON.parse(JSON.stringify(this.config.store))
        return buildSyncBody(plain)
    }

    private localHash (): string {
        return contentHash(serializeSyncBody(this.localBody()))
    }

    private hasLocalChanges (): boolean {
        if (this.deviceState.baseHash === null) {
            return true
        }
        return this.localHash() !== this.deviceState.baseHash
    }

    private runCycle (fromLocalSave = false): Promise<void> {
        if (fromLocalSave) {
            this.cycleRerunFromSave = true
        }
        if (this.cycleInFlight) {
            this.cycleRerun = true
            return this.cycleInFlight
        }
        this.cycleInFlight = this.drainCycles().finally(() => {
            this.cycleInFlight = null
            if (this.cycleRerun || this.cycleRerunFromSave) {
                void this.runCycle(this.cycleRerunFromSave)
            }
        })
        return this.cycleInFlight
    }

    private async drainCycles (): Promise<void> {
        do {
            this.cycleRerun = false
            const fromSave = this.cycleRerunFromSave
            this.cycleRerunFromSave = false
            await this.runCycleGuarded(fromSave)
        } while (this.pendingCycleRerun())
    }

    private pendingCycleRerun (): boolean {
        return this.cycleRerun || this.cycleRerunFromSave
    }

    private async runCycleGuarded (fromLocalSave = false): Promise<void> {
        try {
            await this.runCycleInner(fromLocalSave)
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err)
            console.error('[cloud-drive-sync] runCycle failed', err)
            this.status = 'write_failed'
        }
    }

    private async runCycleInner (fromLocalSave = false): Promise<void> {
        if (!this.config.store.cloudDriveSync?.enabled) {
            this.status = 'disabled'
            return
        }
        if (this.conflictPending || this.conflictDialogOpen) {
            this.status = 'conflict'
            return
        }
        const folder = this.config.store.cloudDriveSync.folderPath
        if (!folder || !fsSync.existsSync(folder)) {
            this.status = 'folder_missing'
            return
        }
        const syncDir = this.getSyncDir()!
        await fs.mkdir(syncDir, { recursive: true })
        try {
            if (this.watcher === null) {
                this.watcher = fsSync.watch(syncDir, { persistent: true }, () => this.zone.run(() => this.onFsEvent()))
            }
        } catch { /* ignore */ }

        const manifestPath = path.join(syncDir, 'manifest.json')
        const statePath = path.join(syncDir, 'state.v1.yaml')

        if (!fsSync.existsSync(manifestPath) || !fsSync.existsSync(statePath)) {
            if (this.syncPackAbsent(syncDir)) {
                await this.handleEmptyFolder(false)
                return
            }
            this.status = 'waiting_download'
            this.lastError = 'Sync pack files are incomplete'
            this.scheduleRetry()
            return
        }
        this.emptyFolderPrompted = false

        let manifest: SyncManifest = {
            schemaVersion: 1,
            revision: 0,
            contentHash: '',
            baseRevision: null,
            baseHash: null,
            updatedAt: '',
            deviceId: '',
            deviceName: '',
            vaultMode: 'secrets',
            vaultVersion: null,
        }
        let stateYaml = ''
        try {
            manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as SyncManifest
            stateYaml = await fs.readFile(statePath, 'utf8')
        } catch {
            this.status = 'waiting_download'
            this.scheduleRetry()
            return
        }

        if (!mergeAllowedForPack(packHashesMatch(stateYaml, manifest.contentHash))) {
            const settled = await this.settleTornPack(syncDir, manifest)
            if (!settled) {
                return
            }
            manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
            stateYaml = await fs.readFile(statePath, 'utf8')
            if (!packHashesMatch(stateYaml, manifest.contentHash)) {
                this.status = 'waiting_download'
                this.lastError = 'Sync pack files do not match yet'
                this.scheduleRetry()
                return
            }
        }
        this.tornMismatchSince = null

        const remoteBody = parseSyncBody(stateYaml)
        const copies = await this.readConflictCopies(syncDir)
        if (copies === 'wait') {
            this.status = 'waiting_download'
            this.lastError = 'A conflict copy is still downloading'
            this.scheduleRetry()
            return
        }
        if (copies === 'ask') {
            await this.enterUnreadableCopyConflict(manifest, stateYaml)
            return
        }

        let folderBody = remoteBody
        for (const copy of copies) {
            const folded = mergeSyncBodies({
                ancestor: this.ancestorBody ?? remoteBody,
                local: folderBody,
                remote: copy.body,
                otherSideName: `the conflict copy ${copy.name}`,
            })
            if (folded.needsAsk) {
                await this.enterUnreadableCopyConflict(manifest, stateYaml)
                return
            }
            if (folded.conflicts.length) {
                await this.enterMergeConflict(
                    { manifest, stateYaml, body: copy.body },
                    folderBody,
                    folded,
                    null,
                )
                return
            }
            folderBody = folded.body
        }

        await this.reconcileWithFolder({ manifest, stateYaml, body: folderBody }, fromLocalSave, copies.map(copy => copy.name))
    }

    private async reconcileWithFolder (pack: PackSnapshot, fromLocalSave: boolean, copyNames: string[]): Promise<void> {
        const local = this.localBody()
        const sameBase = this.deviceState.baseRevision === pack.manifest.revision
            && this.deviceState.baseHash === pack.manifest.contentHash
        const hasAncestor = this.ancestorBody != null && this.deviceState.baseRevision !== null

        if (!hasAncestor) {
            if (!firstAlignNeedsAsk(false, syncBodiesEqual(local, pack.body)) && copyNames.length === 0) {
                this.deviceState.baseRevision = pack.manifest.revision
                this.deviceState.baseHash = pack.manifest.contentHash
                await this.persistDeviceState()
                await this.saveAncestor(pack.body)
                this.status = 'aligned'
                this.lastError = null
                return
            }
            await this.askFirstAlign(pack, local)
            return
        }

        if (sameBase && copyNames.length === 0) {
            if (fromLocalSave && this.hasLocalChanges() && mayWriteWhileConflictPending(this.conflictPending)) {
                await this.commitBody(local, pack.manifest)
            } else if (!this.hasLocalChanges()) {
                this.status = 'aligned'
                this.lastError = null
            } else {
                this.status = 'aligned'
            }
            return
        }

        if (mergeNeedsUnlock(this.vaultNeedsUnlockFromRemote(), local, pack.body)) {
            this.status = 'needs_unlock'
            this.lastError = 'Unlock the vault before passwords can be merged. The vault on this computer was not replaced.'
            try {
                await this.vault.decrypt(this.vault.store!)
            } catch {
                return
            }
        }

        const secrets = await this.readSecretsForMerge(local, pack.body)
        if (secrets === 'ask') {
            await this.enterVaultAsk(pack)
            return
        }

        const merged = mergeSyncBodies({
            ancestor: this.ancestorBody,
            local,
            remote: pack.body,
            localSecrets: secrets?.local ?? null,
            remoteSecrets: secrets?.remote ?? null,
            ancestorSecrets: secrets?.ancestor ?? null,
            vaultLocked: false,
        })

        if (merged.needsAsk) {
            await this.enterVaultAsk(pack)
            return
        }

        if (merged.conflicts.length) {
            await this.enterMergeConflict(pack, local, merged, secrets)
            return
        }

        await this.finishMerge(merged.body, merged.secrets, pack.manifest, pack.body, secrets)
    }

    private async readSecretsForMerge (local: Record<string, any>, remote: Record<string, any>): Promise<{ local: VaultSecretLike[], remote: VaultSecretLike[]|null, ancestor: VaultSecretLike[] }|'ask'|null> {
        if (!this.vault.isEnabled() || !local.vault || !remote.vault) {
            return null
        }
        if (!this.vault.isOpen()) {
            if (mergeNeedsUnlock(true, local, remote)) {
                return 'ask'
            }
            return null
        }
        const first = await this.vault.getPassphrase()
        const opened = await this.decryptSecretsWithPassphrase(local, remote, first)
        if (opened.local && opened.remote) {
            return { local: opened.local, remote: opened.remote, ancestor: opened.ancestor }
        }
        // The remembered password may be the old one after the other computer changed it.
        // Ask again. Do not clear the vault.
        this.vault.forgetPassphrase()
        let second = ''
        try {
            second = await this.vault.getPassphrase()
        } catch {
            return 'ask'
        }
        const retried = await this.decryptSecretsWithPassphrase(local, remote, second)
        const localSecrets = retried.local ?? opened.local
        const remoteSecrets = retried.remote ?? opened.remote
        if (localSecrets && remoteSecrets) {
            return {
                local: localSecrets,
                remote: remoteSecrets,
                ancestor: retried.ancestor.length ? retried.ancestor : opened.ancestor,
            }
        }
        if (localSecrets && retried.local && !remoteSecrets) {
            // This computer already uses the current password. The folder vault is still the old ciphertext.
            return { local: localSecrets, remote: null, ancestor: opened.ancestor }
        }
        return 'ask'
    }

    private async decryptSecretsWithPassphrase (
        local: Record<string, any>,
        remote: Record<string, any>,
        passphrase: string,
    ): Promise<{ local: VaultSecretLike[]|null, remote: VaultSecretLike[]|null, ancestor: VaultSecretLike[] }> {
        const localVault = await this.vault.tryDecrypt(local.vault, passphrase)
        const remoteVault = await this.vault.tryDecrypt(remote.vault, passphrase)
        let ancestor: VaultSecretLike[] = []
        if (this.ancestorBody?.vault) {
            const ancestorVault = await this.vault.tryDecrypt(this.ancestorBody.vault, passphrase)
            ancestor = ancestorVault?.secrets ?? []
        }
        return {
            local: localVault?.secrets ?? null,
            remote: remoteVault?.secrets ?? null,
            ancestor,
        }
    }

    private async finishMerge (
        body: Record<string, any>,
        secrets: VaultSecretLike[]|null,
        manifest: SyncManifest,
        folderBody: Record<string, any>,
        sourceSecrets: { local: VaultSecretLike[], remote: VaultSecretLike[]|null, ancestor: VaultSecretLike[] }|null,
    ): Promise<void> {
        const nextBody = await this.withMergedVault(body, secrets, folderBody, sourceSecrets)
        const latest = await this.readCurrentPack()
        if (latest && folderChangedSince(manifest.revision, manifest.contentHash, latest.manifest.revision, latest.manifest.contentHash)) {
            await this.reconcileWithFolder(latest, false, [])
            return
        }
        const local = this.localBody()
        if (!syncBodiesEqual(nextBody, local) || (secrets && this.vaultNeedsSecretWrite(secrets))) {
            await this.config.applySyncPayload(nextBody, applySyncBodyToLocal)
        }
        const after = this.localBody()
        const latestHash = latest ? latest.manifest.contentHash : null
        const latestBody = latest ? latest.body : null
        if (shouldPublishMergedBody(nextBody, after, latestBody, latestHash) || !latest) {
            await this.commitBody(nextBody, latest ? latest.manifest : manifest)
            return
        }
        await this.alignToCurrentPack(latest)
    }

    private async alignToCurrentPack (pack: PackSnapshot): Promise<void> {
        this.deviceState.baseRevision = pack.manifest.revision
        this.deviceState.baseHash = pack.manifest.contentHash
        await this.persistDeviceState()
        await this.saveAncestor(pack.body)
        this.lastAlignedDisplay = new Date().toLocaleString()
        this.lastError = null
        this.status = 'aligned'
    }

    private vaultNeedsSecretWrite (secrets: VaultSecretLike[]): boolean {
        void secrets
        return false
    }

    private async withMergedVault (
        body: Record<string, any>,
        secrets: VaultSecretLike[]|null,
        folderBody: Record<string, any>,
        sourceSecrets: { local: VaultSecretLike[], remote: VaultSecretLike[]|null, ancestor: VaultSecretLike[] }|null,
    ): Promise<Record<string, any>> {
        if (!secrets || !this.vault.isEnabled() || !this.vault.store) {
            return body
        }
        const kept = vaultCiphertextForMergedSecrets(
            secrets,
            sourceSecrets?.remote ?? null,
            sourceSecrets?.remote ? folderBody.vault : null,
            sourceSecrets?.local ?? null,
            body.vault,
        )
        if (kept !== 'reencrypt' && await this.vaultBlobMatchesMerge(kept, body, secrets)) {
            return { ...body, vault: kept }
        }
        const current = await this.vault.load()
        if (!current) {
            return body
        }
        const stored = await this.vault.encrypt({ config: current.config, secrets: secrets as any })
        return { ...body, vault: stored }
    }

    private async vaultBlobMatchesMerge (blob: unknown, body: Record<string, any>, secrets: VaultSecretLike[]): Promise<boolean> {
        if (!blob || !this.vault.isOpen()) {
            return false
        }
        const passphrase = await this.vault.getPassphrase()
        const opened = await this.vault.tryDecrypt(blob as any, passphrase)
        if (!opened || !secretListsEqual(opened.secrets, secrets)) {
            return false
        }
        if (!body.encrypted) {
            return true
        }
        const strip = (value: Record<string, any>): Record<string, any> => {
            const next = { ...value }
            delete next.vault
            delete next.encrypted
            delete next.configSync
            delete next.appearance
            delete next.hotkeys
            delete next.language
            delete next.accessibility
            delete next.cloudDriveSync
            return next
        }
        return itemsEqual(strip(opened.config ?? {}), strip(body))
    }

    private async commitBody (body: Record<string, any>, previous: SyncManifest|null): Promise<void> {
        for (let attempt = 0; attempt < 5; attempt++) {
            const latest = await this.readCurrentPack()
            if (latest && previous && folderChangedSince(previous.revision, previous.contentHash, latest.manifest.revision, latest.manifest.contentHash)) {
                await this.reconcileWithFolder(latest, false, [])
                return
            }
            if (!latest && previous) {
                this.status = 'waiting_download'
                this.lastError = 'The sync folder changed before Tabby could write. Waiting.'
                this.scheduleRetry()
                return
            }
            if (latest && folderPackAlreadyHasBody(body, latest.manifest.contentHash)) {
                await this.alignToCurrentPack(latest)
                return
            }
            const revision = (latest ? latest.manifest.revision : previous ? previous.revision : 0) + 1
            await this.writeSyncPackage(revision, latest ? latest.manifest : previous, body)
            return
        }
        this.status = 'waiting_download'
        this.scheduleRetry()
    }

    private async readCurrentPack (): Promise<PackSnapshot|null> {
        const syncDir = this.getSyncDir()
        if (!syncDir) {
            return null
        }
        const manifestPath = path.join(syncDir, 'manifest.json')
        const statePath = path.join(syncDir, 'state.v1.yaml')
        if (!fsSync.existsSync(manifestPath) || !fsSync.existsSync(statePath)) {
            return null
        }
        try {
            const manifest: SyncManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
            const stateYaml = await fs.readFile(statePath, 'utf8')
            if (!packHashesMatch(stateYaml, manifest.contentHash)) {
                return null
            }
            return { manifest, stateYaml, body: parseSyncBody(stateYaml) }
        } catch {
            return null
        }
    }

    private async settleTornPack (syncDir: string, manifest: SyncManifest): Promise<boolean> {
        this.status = 'waiting_download'
        this.lastError = 'Sync pack files do not match yet'
        const now = Date.now()
        const since = this.tornMismatchSince ?? now
        this.tornMismatchSince = since

        if (this.checkNowRecover) {
            for (const delay of [1000, 2000, 5000]) {
                await this.sleep(delay)
                if (await this.packCurrentlyMatches(syncDir)) {
                    this.lastError = null
                    return true
                }
            }
        }

        const waitedLongEnough = Date.now() - since >= 8000
        const cooledDown = Date.now() - this.lastTornRepublishAt >= 60000
        if (cooledDown && (this.checkNowRecover || waitedLongEnough) && await this.claimTornRewrite(syncDir) && await this.localMayRepublishTornPack(syncDir, manifest)) {
            this.lastTornRepublishAt = Date.now()
            await this.backupReadablePack(syncDir)
            console.warn('[cloud-drive-sync] torn pack; republishing consistent manifest+state from local config')
            await this.writeSyncPackage(manifest.revision + 1, manifest, this.localBody())
            if (await this.packCurrentlyMatches(syncDir)) {
                this.tornMismatchSince = null
                this.lastError = null
                return true
            }
            return false
        }

        this.scheduleRetry()
        return false
    }

    private async claimTornRewrite (syncDir: string): Promise<boolean> {
        const claimPath = path.join(syncDir, 'rewrite.claim.json')
        let claimDeviceId: string|null = null
        let claimAgeMs: number|null = null
        if (fsSync.existsSync(claimPath)) {
            try {
                const claim = JSON.parse(await fs.readFile(claimPath, 'utf8'))
                claimDeviceId = claim.deviceId ?? null
                claimAgeMs = Date.now() - Date.parse(claim.at)
            } catch {
                claimDeviceId = null
            }
        }
        if (!tornRewriteClaimAllowed(claimDeviceId, claimAgeMs, this.deviceState.deviceId)) {
            return false
        }
        await fs.writeFile(claimPath, JSON.stringify({ deviceId: this.deviceState.deviceId, at: new Date().toISOString() }), 'utf8')
        return true
    }

    private async backupReadablePack (syncDir: string): Promise<void> {
        const conflictsDir = path.join(syncDir, 'conflicts')
        await fs.mkdir(conflictsDir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', '_')
        for (const name of ['manifest.json', 'state.v1.yaml']) {
            const source = path.join(syncDir, name)
            if (fsSync.existsSync(source)) {
                await fs.copyFile(source, path.join(conflictsDir, `${stamp}_torn_${name}`))
            }
        }
        await fs.writeFile(path.join(conflictsDir, `${stamp}_local.yaml`), serializeSyncBody(this.localBody()), 'utf8')
        if (this.ancestorBody) {
            await fs.writeFile(path.join(conflictsDir, `${stamp}_ancestor.yaml`), serializeSyncBody(this.ancestorBody), 'utf8')
        }
    }

    private async localMayRepublishTornPack (syncDir: string, manifest: SyncManifest): Promise<boolean> {
        if (this.vaultNeedsUnlockFromRemote()) {
            return false
        }
        const statePath = path.join(syncDir, 'state.v1.yaml')
        let liveStateYaml = ''
        if (fsSync.existsSync(statePath)) {
            liveStateYaml = await fs.readFile(statePath, 'utf8')
        }
        try {
            const parsed: unknown = parseSyncBody(liveStateYaml)
            if (parsed === null || typeof parsed !== 'object') {
                return false
            }
        } catch {
            // Unreadable body: keep waiting. Do not rewrite revision 1 or guess.
            return false
        }
        const writer = isManifestWriter(manifest.deviceId, this.deviceState.deviceId)
        return mayRepublishTornPack(this.localBody(), liveStateYaml, writer)
    }

    private async packCurrentlyMatches (syncDir: string): Promise<boolean> {
        const manifestPath = path.join(syncDir, 'manifest.json')
        const statePath = path.join(syncDir, 'state.v1.yaml')
        if (!fsSync.existsSync(manifestPath) || !fsSync.existsSync(statePath)) {
            return false
        }
        try {
            const manifest: SyncManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
            const stateYaml = await fs.readFile(statePath, 'utf8')
            return packHashesMatch(stateYaml, manifest.contentHash)
        } catch {
            return false
        }
    }

    private async sleep (ms: number): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, ms))
    }

    private scheduleRetry (): void {
        if (this.retryChainActive) {
            return
        }
        this.retryChainActive = true
        const delays = [1000, 2000, 5000]
        let i = 0
        const finish = () => {
            this.retryChainActive = false
            this.retryTimer = null
        }
        const tick = () => {
            if (i >= delays.length) {
                finish()
                return
            }
            const delay = delays[i++]
            this.retryTimer = setTimeout(() => {
                this.retryTimer = null
                void this.runCycle().then(() => {
                    if (this.status === 'waiting_download') {
                        tick()
                    } else {
                        finish()
                    }
                }, () => finish())
            }, delay)
        }
        tick()
    }

    private async readConflictCopies (syncDir: string): Promise<{ name: string, body: Record<string, any> }[]|'wait'|'ask'> {
        const entries = await fs.readdir(syncDir)
        const copies: { name: string, body: Record<string, any> }[] = []
        for (const name of entries) {
            if (!isConflictCopyName(name) || !name.toLowerCase().endsWith('.yaml') && !name.toLowerCase().endsWith('.yml')) {
                continue
            }
            let text = ''
            try {
                text = await fs.readFile(path.join(syncDir, name), 'utf8')
            } catch {
                return 'wait'
            }
            let parsed: unknown = null
            try {
                parsed = parseSyncBody(text)
            } catch {
                return 'wait'
            }
            if (!syncBodyLooksComplete(parsed)) {
                return 'ask'
            }
            copies.push({ name, body: parsed as Record<string, any> })
        }
        return copies
    }

    private async enterUnreadableCopyConflict (manifest: SyncManifest, remoteYaml: string): Promise<void> {
        await this.saveConflictCopies(manifest, remoteYaml, null, true)
        this.conflictPending = true
        this.status = 'conflict'
        this.conflictDialogOpen = true
        try {
            await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant(
                    'A cloud conflict copy needs your attention.\n' +
                    'The official files were not renamed or replaced. Copies were saved under conflicts.',
                ),
                buttons: [this.translate.instant('Decide later')],
                defaultId: 0,
                cancelId: 0,
            })
        } finally {
            this.conflictDialogOpen = false
        }
    }

    private async askFirstAlign (pack: PackSnapshot, local: Record<string, any>): Promise<void> {
        const diff = describeAlignmentDiff(local, pack.body)
        await this.saveConflictCopies(pack.manifest, pack.stateYaml, null, false)
        this.conflictPending = true
        this.status = 'conflict'
        this.conflictDialogOpen = true
        try {
            const result = await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant(
                    'This computer has not been aligned with this folder yet.\n' +
                    'Tabby will not merge or overwrite until you choose.',
                ),
                detail: this.formatTranslatedAlignmentDiff(diff, 'folder'),
                buttons: [
                    this.translate.instant('Use this computer\'s version'),
                    this.translate.instant('Use the sync folder\'s version'),
                    this.translate.instant('Merge items that do not conflict'),
                    this.translate.instant('Decide later'),
                ],
                defaultId: 3,
                cancelId: 3,
            })
            if (result.response === 3) {
                return
            }
            this.conflictPending = false
            if (result.response === 0) {
                await this.commitBody(local, pack.manifest)
                return
            }
            if (result.response === 1) {
                await this.applyRemote(pack.body, pack.manifest)
                return
            }
            const secrets = await this.readSecretsForMerge(local, pack.body)
            if (secrets === 'ask') {
                this.conflictPending = true
                this.status = 'needs_unlock'
                return
            }
            const merged = mergeSyncBodies({
                ancestor: null,
                local,
                remote: pack.body,
                localSecrets: secrets?.local ?? null,
                remoteSecrets: secrets?.remote ?? null,
                ancestorSecrets: [],
            })
            if (merged.conflicts.length) {
                this.conflictPending = true
                await this.enterMergeConflict(pack, local, merged, secrets)
                return
            }
            await this.finishMerge(merged.body, merged.secrets, pack.manifest, pack.body, secrets)
        } finally {
            this.conflictDialogOpen = false
        }
    }

    private async enterVaultAsk (pack: PackSnapshot): Promise<void> {
        await this.saveConflictCopies(pack.manifest, pack.stateYaml, null, false)
        this.conflictPending = true
        this.status = 'conflict'
        this.conflictDialogOpen = true
        try {
            await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant(
                    'The vault could not be merged. This computer kept its current vault.\n' +
                    'Copies were saved under conflicts. The vault was not cleared.',
                ),
                buttons: [this.translate.instant('Decide later')],
                defaultId: 0,
                cancelId: 0,
            })
        } finally {
            this.conflictDialogOpen = false
        }
    }

    private async enterMergeConflict (
        pack: PackSnapshot,
        local: Record<string, any>,
        merged: ReturnType<typeof mergeSyncBodies>,
        secrets: { local: VaultSecretLike[], remote: VaultSecretLike[]|null, ancestor: VaultSecretLike[] }|null,
    ): Promise<void> {
        await this.saveConflictCopies(pack.manifest, pack.stateYaml, null, false)
        this.conflictPending = true
        this.status = 'conflict'
        this.conflictDialogOpen = true
        try {
            const modal = this.ngbModal.open(SyncConflictModalComponent, { size: 'lg' })
            modal.componentInstance.conflicts = merged.conflicts
            const choices = await modal.result.catch(() => null)
            if (!choices) {
                return
            }
            const resolved = applyConflictChoices(
                merged,
                local,
                pack.body,
                secrets?.local ?? null,
                secrets?.remote ?? null,
                choices,
            )
            if (resolved.conflicts.length) {
                return
            }
            this.conflictPending = false
            await this.finishMerge(resolved.body, resolved.secrets, pack.manifest, pack.body, secrets)
        } finally {
            this.conflictDialogOpen = false
        }
    }

    private async saveConflictCopies (manifest: SyncManifest|null, remoteYaml: string, cloudCopyYaml: string|null, fromCloud: boolean): Promise<void> {
        const syncDir = this.getSyncDir()!
        const conflictsDir = path.join(syncDir, 'conflicts')
        await fs.mkdir(conflictsDir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', '_')
        await fs.writeFile(path.join(conflictsDir, `${stamp}_local.yaml`), serializeSyncBody(this.localBody()), 'utf8')
        await fs.writeFile(path.join(conflictsDir, `${stamp}_remote.yaml`), cloudCopyYaml ?? remoteYaml, 'utf8')
        const note = [
            `Local device: ${this.deviceState.deviceName}`,
            `Base revision: ${this.deviceState.baseRevision ?? 'none'}`,
            `Folder revision: ${manifest?.revision ?? 'unknown'}`,
            `Folder writer: ${manifest?.deviceName ?? 'cloud copy'}`,
            fromCloud ? 'Source: cloud conflict copy' : '',
        ].filter(Boolean).join('\n')
        await fs.writeFile(path.join(conflictsDir, `${stamp}_note.txt`), note, 'utf8')
    }

    private async applyRemote (remoteBody: Record<string, any>, manifest: Partial<SyncManifest>): Promise<void> {
        if (remoteBody.vault && this.vault.isEnabled()) {
            const opened = await this.unlockRemoteVault(remoteBody.vault)
            if (!opened) {
                this.conflictPending = true
                this.status = 'needs_unlock'
                this.lastError = 'Unlock the vault before passwords can be merged. The vault on this computer was not replaced.'
                return
            }
        }
        await this.config.applySyncPayload(remoteBody, applySyncBodyToLocal)
        this.deviceState.baseRevision = manifest.revision ?? null
        this.deviceState.baseHash = manifest.contentHash ?? contentHash(serializeSyncBody(remoteBody))
        await this.persistDeviceState()
        await this.saveAncestor(remoteBody)
        this.lastAlignedDisplay = new Date().toLocaleString()
        this.status = 'aligned'
        this.conflictPending = false
    }

    private async writeSyncPackage (revision: number, previousManifest: SyncManifest|null, body: Record<string, any>): Promise<void> {
        const syncDir = this.getSyncDir()!
        const stateTmp = path.join(syncDir, 'state.v1.yaml.tmp')
        const statePath = path.join(syncDir, 'state.v1.yaml')
        const manifestPath = path.join(syncDir, 'manifest.json')

        try {
            const yamlText = serializeSyncBody(body)
            const hash = contentHash(yamlText)

            if (fsSync.existsSync(statePath)) {
                await fs.copyFile(statePath, path.join(syncDir, 'state.v1.yaml.bak'))
            }
            if (fsSync.existsSync(manifestPath)) {
                await fs.copyFile(manifestPath, path.join(syncDir, 'manifest.json.bak'))
            }
            await fs.writeFile(stateTmp, yamlText, 'utf8')
            await fs.rename(stateTmp, statePath)

            const manifest: SyncManifest = {
                schemaVersion: 1,
                revision,
                contentHash: hash,
                baseRevision: previousManifest?.revision ?? this.deviceState.baseRevision,
                baseHash: previousManifest?.contentHash ?? this.deviceState.baseHash,
                updatedAt: new Date().toISOString(),
                deviceId: this.deviceState.deviceId,
                deviceName: this.config.store.cloudDriveSync.deviceName || this.deviceState.deviceName,
                vaultMode: 'secrets',
                vaultVersion: this.vault.store?.version ?? null,
            }
            const manifestTmp = path.join(syncDir, 'manifest.json.tmp')
            await fs.writeFile(manifestTmp, JSON.stringify(manifest, null, 2), 'utf8')
            await fs.rename(manifestTmp, manifestPath)

            this.deviceState.baseRevision = revision
            this.deviceState.baseHash = hash
            this.deviceState.syncedFolderPath = this.config.store.cloudDriveSync.folderPath
            await this.persistDeviceState()
            await this.saveAncestor(body)
            this.lastAlignedDisplay = new Date().toLocaleString()
            this.lastError = null
            this.status = 'aligned'
            this.conflictPending = false
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err)
            console.error('[cloud-drive-sync] writeSyncPackage failed', err)
            this.status = 'write_failed'
        }
    }

    async exportToFile (): Promise<boolean> {
        let yamlText = ''
        try {
            yamlText = serializeSyncBody(this.localBody())
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err)
            console.error('[cloud-drive-sync] export build failed', err)
            throw err
        }
        const filePath = await this.platform.saveYamlFile('tabby-export.yaml', yamlText.length)
        if (!filePath) {
            return false
        }
        await fs.writeFile(filePath, yamlText, 'utf8')
        return true
    }

    async importFromFile (): Promise<void> {
        const filePath = await this.platform.pickYamlFile()
        if (!filePath) {
            return
        }
        const yamlText = await fs.readFile(filePath, 'utf8')
        const imported = parseSyncBody(yamlText)
        const local = this.localBody()
        if (!syncBodiesEqual(imported, local)) {
            this.conflictPending = true
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', '_')
            const syncDir = this.getSyncDir()
            if (syncDir) {
                const conflictsDir = path.join(syncDir, 'conflicts')
                await fs.mkdir(conflictsDir, { recursive: true })
                await fs.writeFile(path.join(conflictsDir, `${stamp}_local.yaml`), serializeSyncBody(local), 'utf8')
                await fs.writeFile(path.join(conflictsDir, `${stamp}_remote.yaml`), yamlText, 'utf8')
            }
            const diff = describeAlignmentDiff(local, imported)
            const result = await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant(
                    'The import file differs from this computer. Nothing was overwritten.',
                ),
                detail: this.formatTranslatedAlignmentDiff(diff, 'import'),
                buttons: [
                    this.translate.instant('Keep this computer\'s version'),
                    this.translate.instant('Use the import file'),
                    this.translate.instant('Merge items that do not conflict'),
                    this.translate.instant('Decide later'),
                ],
                defaultId: 3,
                cancelId: 3,
            })
            this.conflictPending = false
            if (result.response === 3 || result.response === 0) {
                return
            }
            if (result.response === 2) {
                const merged = mergeSyncBodies({
                    ancestor: null,
                    local,
                    remote: imported,
                    otherSideName: 'the import file',
                })
                if (merged.conflicts.length) {
                    this.conflictPending = true
                    this.status = 'conflict'
                    const modal = this.ngbModal.open(SyncConflictModalComponent, { size: 'lg' })
                    modal.componentInstance.conflicts = merged.conflicts
                    const choices = await modal.result.catch(() => null)
                    if (!choices) {
                        return
                    }
                    const resolved = applyConflictChoices(merged, local, imported, null, null, choices)
                    this.conflictPending = false
                    await this.config.applySyncPayload(resolved.body, applySyncBodyToLocal)
                } else {
                    await this.config.applySyncPayload(merged.body, applySyncBodyToLocal)
                }
                if (this.config.store.cloudDriveSync.enabled) {
                    await this.runCycle(true)
                }
                return
            }
        }
        await this.config.applySyncPayload(imported, applySyncBodyToLocal)
        if (this.config.store.cloudDriveSync.enabled) {
            await this.runCycle(true)
        }
    }

    private async unlockRemoteVault (vaultBlob: unknown): Promise<boolean> {
        try {
            const first = await this.vault.getPassphrase()
            if (await this.vault.tryDecrypt(vaultBlob as any, first)) {
                return true
            }
            this.vault.forgetPassphrase()
            const second = await this.vault.getPassphrase()
            return await this.vault.tryDecrypt(vaultBlob as any, second) !== null
        } catch {
            return false
        }
    }

    private formatTranslatedAlignmentDiff (diff: ReturnType<typeof describeAlignmentDiff>, other: 'folder'|'import'): string {
        return formatAlignmentDiff(diff, other === 'folder' ? 'the sync folder' : 'the import file', {
            onlyLocal: this.translate.instant('Only on this computer'),
            onlyOther: other === 'folder'
                ? this.translate.instant('Only in the sync folder')
                : this.translate.instant('Only in the import file'),
            bothDifferent: this.translate.instant('On both, but different'),
            none: this.translate.instant('(none)'),
        })
    }

    vaultIsConfigured (): boolean {
        return this.vault.isEnabled()
    }

    vaultNeedsUnlockFromRemote (): boolean {
        return this.vault.isEnabled() && !this.vault.isOpen()
    }

    isVaultVersion1 (): boolean {
        const v = this.vault.store
        return !!v && isStoredVaultV1(v)
    }
}

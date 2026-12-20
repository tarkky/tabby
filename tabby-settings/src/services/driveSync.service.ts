import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import { Injectable, NgZone } from '@angular/core'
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

export type DriveSyncStatus =
    | 'disabled'
    | 'watching'
    | 'waiting_download'
    | 'folder_missing'
    | 'conflict'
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

    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private vault: VaultService,
        private translate: TranslateService,
        private zone: NgZone,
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
            // File deleted while the app was running — drop in-memory baseline.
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
        this.reconcileFolderBaseline()
        await this.persistDeviceState()
    }

    /**
     * If the user picks a different sync root, clear the revision baseline so an
     * empty sync/ gets seeded (write) instead of waiting forever for a download.
     */
    private reconcileFolderBaseline (): void {
        const folder = this.config.store.cloudDriveSync?.folderPath ?? null
        const prev = this.deviceState.syncedFolderPath ?? null
        if (folder && prev && path.resolve(folder) !== path.resolve(prev)) {
            this.deviceState.baseRevision = null
            this.deviceState.baseHash = null
        }
        if (folder) {
            this.deviceState.syncedFolderPath = folder
        }
    }

    /** Call after the settings UI changes folderPath. */
    async onFolderPathChanged (): Promise<void> {
        this.reconcileFolderBaseline()
        await this.persistDeviceState()
        if (this.config.store.cloudDriveSync.enabled) {
            await this.runCycle()
        }
    }

    private async persistDeviceState (): Promise<void> {
        await fs.writeFile(this.deviceFilePath(), JSON.stringify(this.deviceState, null, 2), 'utf8')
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
        // Transient: runCycle always replaces this with aligned / waiting / failed.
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

    /**
     * Manual / enable path: reload disk baseline, and if sync/ has no pack,
     * always seed — never leave Status stuck on "watching".
     */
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
            await this.reseedEmptySyncPack()
            return
        }
        // Manual check may re-prompt after "Decide later" (in-memory suppress).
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

    /** True when the cloud sync/ directory has no pack files at all. */
    private syncPackAbsent (syncDir: string): boolean {
        return !fsSync.existsSync(path.join(syncDir, 'manifest.json'))
            && !fsSync.existsSync(path.join(syncDir, 'state.v1.yaml'))
    }

    /**
     * Clear stale baseline and write revision 1. Used when sync/ is empty but
     * device.json still has baseRevision (common after failed/partial setups).
     */
    private async reseedEmptySyncPack (): Promise<void> {
        this.deviceState.baseRevision = null
        this.deviceState.baseHash = null
        await this.writeSyncPackage(1, null)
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
        // Must use the raw store snapshot — ConfigProxy breaks deepClone/JSON.stringify
        // and then export shows no dialog / sync stays on "watching" with an empty sync/.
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
        // Single-flight: a hash-mismatch retry storm used to append every call onto
        // an unbounded promise chain, so the renderer re-read the sync pack
        // thousands of times a second and grew to the ~4 GB V8 heap limit.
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
            // Read through a helper: TS narrows the flags to false after the
            // assignments above, and concurrent runCycle() calls set them again.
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
        // Already in conflict (dialog open or Decide later) — do not re-enter.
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

        if (!fsSync.existsSync(manifestPath)) {
            // Seed when: (1) first sync, (2) folder changed (baseline cleared), or
            // (3) pack files are completely absent but device.json still has a
            // stale baseRevision — otherwise Status sticks on "watching" / waiting
            // and sync/ stays empty.
            if (this.deviceState.baseRevision === null || this.syncPackAbsent(syncDir)) {
                await this.reseedEmptySyncPack()
                return
            }
            this.status = 'waiting_download'
            this.scheduleRetry()
            return
        }

        const cloudCopy = await this.findCloudConflictCopy(syncDir)
        if (cloudCopy) {
            await this.enterConflict(null, await fs.readFile(statePath, 'utf8').catch(() => ''), cloudCopy, true)
            return
        }

        let manifest: SyncManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
        let stateYaml = ''
        if (fsSync.existsSync(statePath)) {
            stateYaml = await fs.readFile(statePath, 'utf8')
        }
        if (!packHashesMatch(stateYaml, manifest.contentHash)) {
            const settled = await this.settleTornPack(syncDir, manifest)
            if (!settled) {
                return
            }
            manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
            stateYaml = fsSync.existsSync(statePath) ? await fs.readFile(statePath, 'utf8') : ''
            if (!packHashesMatch(stateYaml, manifest.contentHash)) {
                this.status = 'waiting_download'
                this.lastError = 'Sync pack files do not match yet'
                this.scheduleRetry()
                return
            }
        }
        this.tornMismatchSince = null

        const remoteBody = parseSyncBody(stateYaml)
        const sameBase = this.deviceState.baseRevision === manifest.revision
            && this.deviceState.baseHash === manifest.contentHash

        if (sameBase) {
            // conflictPending already excluded at runCycleInner entry
            if (fromLocalSave && this.hasLocalChanges()) {
                await this.writeSyncPackage(manifest.revision + 1, manifest)
            } else {
                this.status = 'aligned'
            }
            return
        }

        const firstAlign = this.deviceState.baseRevision === null
        const remoteDiffersFromLocal = !syncBodiesEqual(remoteBody, this.localBody())

        if (!this.hasLocalChanges() && !firstAlign) {
            await this.applyRemote(remoteBody, manifest)
            return
        }

        if (firstAlign && !remoteDiffersFromLocal) {
            this.deviceState.baseRevision = manifest.revision
            this.deviceState.baseHash = manifest.contentHash
            await this.persistDeviceState()
            this.status = 'aligned'
            return
        }

        if (firstAlign || this.hasLocalChanges()) {
            await this.enterConflict(manifest, stateYaml, null, false)
        }
    }

    /**
     * Torn pack: wait briefly for the cloud client to finish the pair.
     * Do not apply the mismatched body and do not restore .bak.
     * Republish only from a computer whose unlocked local config is complete
     * enough; the previous manifest writer does not win by identity alone.
     */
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
        if (cooledDown && (this.checkNowRecover || waitedLongEnough) && await this.localMayRepublishTornPack(syncDir, manifest)) {
            this.lastTornRepublishAt = Date.now()
            console.warn('[cloud-drive-sync] torn pack; republishing consistent manifest+state from local config')
            await this.writeSyncPackage(manifest.revision + 1, manifest)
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

    private async localMayRepublishTornPack (syncDir: string, manifest: SyncManifest): Promise<boolean> {
        if (this.vaultNeedsUnlockFromRemote()) {
            return false
        }
        const statePath = path.join(syncDir, 'state.v1.yaml')
        let liveStateYaml = ''
        if (fsSync.existsSync(statePath)) {
            liveStateYaml = await fs.readFile(statePath, 'utf8')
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
        // Hash mismatch used to call this on every cycle. Each call started a new
        // timer chain and left the previous timeouts alive, so retries multiplied
        // until the renderer busy-looped on manifest.json + state.v1.yaml.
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

    private async findCloudConflictCopy (syncDir: string): Promise<string|null> {
        const entries = await fs.readdir(syncDir)
        for (const name of entries) {
            const lower = name.toLowerCase()
            if ((lower.includes('conflict') || name.includes('冲突')) && name.endsWith('.yaml')) {
                return fs.readFile(path.join(syncDir, name), 'utf8')
            }
        }
        return null
    }

    private async enterConflict (manifest: SyncManifest|null, remoteYaml: string, cloudCopyYaml: string|null, fromCloud: boolean): Promise<void> {
        // Atomic under JS single-thread: first caller owns the conflict; others bail.
        if (this.conflictPending || this.conflictDialogOpen) {
            this.status = 'conflict'
            return
        }
        this.conflictPending = true
        this.status = 'conflict'
        const syncDir = this.getSyncDir()!
        const conflictsDir = path.join(syncDir, 'conflicts')
        await fs.mkdir(conflictsDir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', '_')
        const localYaml = serializeSyncBody(this.localBody())
        const remoteContent = cloudCopyYaml ?? remoteYaml
        await fs.writeFile(path.join(conflictsDir, `${stamp}_local.yaml`), localYaml, 'utf8')
        await fs.writeFile(path.join(conflictsDir, `${stamp}_remote.yaml`), remoteContent, 'utf8')
        const note = [
            `Local device: ${this.deviceState.deviceName}`,
            `Base revision: ${this.deviceState.baseRevision ?? 'none'}`,
            `Folder revision: ${manifest?.revision ?? 'unknown'}`,
            `Remote device: ${manifest?.deviceName ?? 'cloud copy'}`,
            fromCloud ? 'Source: cloud conflict copy' : '',
        ].filter(Boolean).join('\n')
        await fs.writeFile(path.join(conflictsDir, `${stamp}_note.txt`), note, 'utf8')

        // Cycles are serialized; conflictPending ownership was taken above — open one dialog.
        this.conflictDialogOpen = true
        try {
            if (cloudCopyYaml) {
                await this.showConflictDialog(true, manifest)
            } else {
                await this.showConflictDialog(false, manifest)
            }
        } finally {
            this.conflictDialogOpen = false
        }
    }

    private async showConflictDialog (cloudCopy: boolean, manifest: SyncManifest|null): Promise<void> {
        const deviceName = this.deviceState.deviceName
        let message = ''
        if (cloudCopy) {
            message = this.translate.instant(
                'A cloud conflict copy was found. Tabby will not rename it to the official file.\n' +
                'Both copies were saved under conflicts. Choose which side to keep.',
            )
        } else if (this.deviceState.baseRevision === null) {
            message = this.translate.instant(
                'This computer has not been aligned with this folder yet.\n\n' +
                'This computer ({device}): not yet aligned\n' +
                'Folder version: {rev} from "{remote}"',
                { device: deviceName, rev: manifest?.revision ?? '?', remote: manifest?.deviceName ?? '?' },
            )
        } else {
            message = this.translate.instant(
                'Both computers changed the config. Tabby did not overwrite either side.\n' +
                'Copies are in the sync folder under conflicts.\n\n' +
                'This computer ({device}): based on version {base}\n' +
                'Folder version: {rev} from "{remote}"',
                {
                    device: deviceName,
                    base: this.deviceState.baseRevision,
                    rev: manifest?.revision ?? '?',
                    remote: manifest?.deviceName ?? '?',
                },
            )
        }

        const result = await this.platform.showMessageBox({
            type: 'warning',
            message,
            buttons: [
                this.translate.instant('Use this computer\'s version'),
                this.translate.instant('Use the other computer\'s version'),
                this.translate.instant('Decide later'),
            ],
            defaultId: 2,
            cancelId: 2,
        })

        if (result.response === 2) {
            return
        }
        if (result.response === 0) {
            await this.resolveUseLocal(manifest)
        } else {
            await this.resolveUseRemote(manifest)
        }
    }

    private async resolveUseLocal (manifest: SyncManifest|null): Promise<void> {
        const nextRev = (manifest?.revision ?? 0) + 1
        await this.writeSyncPackage(nextRev, manifest)
        this.conflictPending = false
        this.status = 'aligned'
    }

    private async resolveUseRemote (manifest: SyncManifest|null): Promise<void> {
        const statePath = path.join(this.getSyncDir()!, 'state.v1.yaml')
        const stateYaml = await fs.readFile(statePath, 'utf8')
        const remoteBody = parseSyncBody(stateYaml)
        await this.applyRemote(remoteBody, manifest ?? {
            revision: 0,
            contentHash: contentHash(stateYaml),
        } as SyncManifest)
        this.conflictPending = false
    }

    private async applyRemote (remoteBody: Record<string, any>, manifest: Partial<SyncManifest>): Promise<void> {
        await this.config.applySyncPayload(remoteBody, applySyncBodyToLocal)
        this.deviceState.baseRevision = manifest.revision ?? null
        this.deviceState.baseHash = manifest.contentHash ?? contentHash(serializeSyncBody(remoteBody))
        await this.persistDeviceState()
        this.lastAlignedDisplay = new Date().toLocaleString()
        this.status = 'aligned'
    }

    private async writeSyncPackage (revision: number, previousManifest: SyncManifest|null): Promise<void> {
        const syncDir = this.getSyncDir()!
        const stateTmp = path.join(syncDir, 'state.v1.yaml.tmp')
        const statePath = path.join(syncDir, 'state.v1.yaml')
        const manifestPath = path.join(syncDir, 'manifest.json')

        try {
            // localBody/serialize must be inside try — otherwise a ConfigProxy throw
            // leaves Status stuck on "watching" with an empty sync/.
            const body = this.localBody()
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
            this.lastAlignedDisplay = new Date().toLocaleString()
            this.lastError = null
            this.status = 'aligned'
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err)
            console.error('[cloud-drive-sync] writeSyncPackage failed', err)
            this.status = 'write_failed'
        }
    }

    /** @returns true if a file was written; false if the user canceled the dialog. */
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
        if (!syncBodiesEqual(imported, this.localBody())) {
            this.conflictPending = true
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', '_')
            const syncDir = this.getSyncDir()
            if (syncDir) {
                const conflictsDir = path.join(syncDir, 'conflicts')
                await fs.mkdir(conflictsDir, { recursive: true })
                await fs.writeFile(path.join(conflictsDir, `${stamp}_local.yaml`), serializeSyncBody(this.localBody()), 'utf8')
                await fs.writeFile(path.join(conflictsDir, `${stamp}_remote.yaml`), yamlText, 'utf8')
            }
            const result = await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant(
                    'The import file differs from this computer. Choose which version to keep.',
                ),
                buttons: [
                    this.translate.instant('Use this computer\'s version'),
                    this.translate.instant('Use the other computer\'s version'),
                    this.translate.instant('Decide later'),
                ],
                defaultId: 2,
                cancelId: 2,
            })
            this.conflictPending = false
            if (result.response === 2) {
                return
            }
            if (result.response === 0) {
                return
            }
        }
        await this.config.applySyncPayload(imported, applySyncBodyToLocal)
        if (this.config.store.cloudDriveSync.enabled) {
            await this.runCycle(true)
        }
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

/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import * as crypto from 'crypto'
import { Component, HostBinding } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import {
    BaseComponent,
    VaultService,
    VaultSecret,
    Vault,
    PlatformService,
    ConfigService,
    VAULT_SECRET_TYPE_FILE,
    PromptModalComponent,
    VaultFileSecret,
    TranslateService,
    NotificationsService,
} from 'tabby-core'
import { SetVaultPassphraseModalComponent } from './setVaultPassphraseModal.component'
import { ShowSecretModalComponent } from './showSecretModal.component'
import {
    convertPpkToOpenSSH,
    convertPpkWithPassphraseCandidates,
    ppkHeaderRequiresPassphrase,
} from '../cloudDriveSync/ppkToOpenSSH'
import {
    isOpenSSHOrPemPrivateKey,
    isPuttyPrivateKey,
    privateKeyPath,
    profileKeyMatchesSelectedPath,
} from '../cloudDriveSync/privateKeyDetect'


/** @hidden */
@Component({
    selector: 'vault-settings-tab',
    templateUrl: './vaultSettingsTab.component.pug',
})
export class VaultSettingsTabComponent extends BaseComponent {
    vaultContents: Vault|null = null
    VAULT_SECRET_TYPE_FILE = VAULT_SECRET_TYPE_FILE
    searchTerm = ''
    @HostBinding('class.content-box') true

    constructor (
        public vault: VaultService,
        public config: ConfigService,
        private platform: PlatformService,
        private ngbModal: NgbModal,
        private translate: TranslateService,
        private notifications: NotificationsService,
    ) {
        super()
        if (vault.isOpen()) {
            this.loadVault()
        }
    }

    async loadVault (): Promise<void> {
        this.vaultContents = await this.vault.load()
    }

    get filteredSecrets (): VaultSecret[] {
        const term = this.searchTerm.toLowerCase()
        return this.vaultContents?.secrets.filter(
            secret => this.getSecretLabel(secret).toLowerCase().includes(term),
        ) ?? []
    }

    async enableVault () {
        const modal = this.ngbModal.open(SetVaultPassphraseModalComponent)
        const newPassphrase = await modal.result.catch(() => null)
        if (newPassphrase) {
            await this.vault.setEnabled(true, newPassphrase)
            this.vaultContents = await this.vault.load(newPassphrase)
        }
    }

    async disableVault () {
        if ((await this.platform.showMessageBox(
            {
                type: 'warning',
                message: this.translate.instant('Delete vault contents?'),
                buttons: [
                    this.translate.instant('Delete'),
                    this.translate.instant('Keep'),
                ],
                defaultId: 1,
                cancelId: 1,
            },
        )).response === 0) {
            await this.vault.setEnabled(false)
        }
    }

    async changePassphrase () {
        if (!this.vaultContents) {
            this.vaultContents = await this.vault.load()
        }
        if (!this.vaultContents) {
            return
        }
        const modal = this.ngbModal.open(SetVaultPassphraseModalComponent)
        const newPassphrase = await modal.result.catch(() => null)
        if (newPassphrase) {
            await this.vault.save(this.vaultContents, newPassphrase)
            this.vaultContents = await this.vault.load(newPassphrase)
        }
    }

    async toggleConfigEncrypted () {
        this.config.store.encrypted = !this.config.store.encrypted
        try {
            await this.config.save()
        } catch (e) {
            this.config.store.encrypted = !this.config.store.encrypted
            throw e
        }
    }

    getSecretLabel (secret: VaultSecret) {
        if (secret.type === 'ssh:password') {
            return this.translate.instant('SSH password for {user}@{host}:{port}', (secret as any).key)
        }
        if (secret.type === 'ssh:key-passphrase') {
            return this.translate.instant('Passphrase for a private key with hash {hash}...', { hash: (secret as any).key.hash.substring(0, 8) })
        }
        if (secret.type === VAULT_SECRET_TYPE_FILE) {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
            return this.translate.instant('File: {description}', (secret as VaultFileSecret).key)
        }
        // A plugin's secret: listed by the description its key carries, when it has one
        if (typeof (secret.key as any).description === 'string' && (secret.key as any).description) {
            return (secret.key as any).description
        }
        return this.translate.instant('Unknown secret of type {type} for {key}', { type: secret.type, key: JSON.stringify(secret.key) })
    }

    showSecret (secret: VaultSecret) {
        if (!this.vaultContents) {
            return
        }
        const modal = this.ngbModal.open(ShowSecretModalComponent)
        modal.componentInstance.title = this.getSecretLabel(secret)
        modal.componentInstance.secret = secret

    }

    removeSecret (secret: VaultSecret) {
        if (!this.vaultContents) {
            return
        }
        this.vaultContents.secrets = this.vaultContents.secrets.filter(x => x !== secret)
        this.vault.removeSecret(secret.type, secret.key)
    }

    async replaceFileContent (secret: VaultFileSecret) {
        const transfers = await this.platform.startUpload()
        if (!transfers.length) {
            return
        }
        await this.vault.updateSecret(secret, {
            ...secret,
            value: Buffer.from(await transfers[0].readAll()).toString('base64'),
        })
        this.loadVault()
    }

    async renameFile (secret: VaultFileSecret) {
        const modal = this.ngbModal.open(PromptModalComponent)
        modal.componentInstance.prompt = this.translate.instant('New name')
        modal.componentInstance.value = secret.key.description

        const description = (await modal.result.catch(() => null))?.value
        if (!description) {
            return
        }

        await this.vault.updateSecret(secret, {
            ...secret,
            key: {
                ...secret.key,
                description,
            },
        })

        this.loadVault()
    }

    async exportFile (secret: VaultFileSecret) {
        this.vault.forgetPassphrase()

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
        secret = (await this.vault.getSecret(secret.type, secret.key)) as VaultFileSecret

        const content = Buffer.from(secret.value, 'base64')
        const download = await this.platform.startDownload(secret.key.description, 0o600, content.length)

        if (download) {
            await download.write(content)
            download.close()
        }
    }

    /**
     * Import OpenSSH/PEM or PuTTY .ppk private keys into the vault as file secrets (vault://).
     * Optionally retarget SSH profiles that still point at the same local path.
     */
    async importPrivateKey (): Promise<void> {
        if (!this.vault.isEnabled()) {
            this.notifications.error(this.translate.instant('Set a vault master password first.'))
            return
        }
        if (!this.vaultContents) {
            this.vaultContents = await this.vault.load()
        }
        if (!this.vaultContents) {
            return
        }

        const transfers = await this.platform.startUpload({
            multiple: true,
            filters: [
                {
                    name: this.translate.instant('Private keys'),
                    extensions: ['pem', 'key', 'ppk'],
                },
                { name: this.translate.instant('All Files'), extensions: ['*'] },
            ],
        })
        if (!transfers.length) {
            return
        }

        let imported = 0
        let retargeted = 0
        let askRetarget: boolean|null = null

        for (const transfer of transfers) {
            const name = transfer.getName()
            const selectedPath = transfer.getPath()
            const contents = Buffer.from(await transfer.readAll())
            transfer.close()

            let pemText: string|null = null

            if (isPuttyPrivateKey(contents, selectedPath ?? name)) {
                const text = contents.toString('utf8')
                let converted = await convertPpkWithPassphraseCandidates(text, [''])
                if (!converted.ok) {
                    const needsPassphrase =
                        converted.reason === 'passphrase_required' ||
                        converted.reason === 'wrong_passphrase' ||
                        ppkHeaderRequiresPassphrase(contents)
                    if (!needsPassphrase) {
                        this.notifications.error(
                            this.translate.instant('Could not import private key'),
                            converted.message,
                        )
                        continue
                    }
                    const modal = this.ngbModal.open(PromptModalComponent)
                    modal.componentInstance.password = true
                    modal.componentInstance.prompt = this.translate.instant(
                        'Passphrase for PuTTY key ({name})',
                        { name },
                    )
                    const passphrase = (await modal.result.catch(() => null))?.value
                    if (!passphrase) {
                        this.notifications.error(
                            this.translate.instant('Encrypted PuTTY key needs a passphrase'),
                            this.translate.instant(
                                'Could not import {names} into the vault without the key passphrase. The file path was left unchanged.',
                                { names: name },
                            ),
                        )
                        continue
                    }
                    converted = await convertPpkToOpenSSH(text, passphrase)
                    if (!converted.ok) {
                        this.notifications.error(
                            this.translate.instant('Could not import private key'),
                            converted.message,
                        )
                        continue
                    }
                }
                pemText = converted.privateKey
            } else if (isOpenSSHOrPemPrivateKey(contents)) {
                pemText = contents.toString('utf8')
            } else {
                this.notifications.error(
                    this.translate.instant('Could not import private key'),
                    this.translate.instant(
                        'Unsupported key format for {name}. Use OpenSSH/PEM or a PuTTY .ppk file.',
                        { name },
                    ),
                )
                continue
            }

            const fileId = crypto.randomBytes(32).toString('hex')
            const vaultRef = `vault://${fileId}`
            await this.vault.addSecret({
                type: VAULT_SECRET_TYPE_FILE,
                key: {
                    id: fileId,
                    description: name,
                },
                value: Buffer.from(pemText, 'utf8').toString('base64'),
            })
            imported++

            if (selectedPath) {
                const matchCount = this.countProfilesMatchingPath(selectedPath)
                if (matchCount > 0) {
                    if (askRetarget === null) {
                        const answer = await this.platform.showMessageBox({
                            type: 'warning',
                            message: this.translate.instant(
                                'Update SSH profiles that still point at this key file?',
                            ),
                            detail: this.translate.instant(
                                '{count} connection(s) still use a local file path for this key. Point them at the new vault entry so they work after restore.',
                                { count: matchCount },
                            ),
                            buttons: [
                                this.translate.instant('Update profiles'),
                                this.translate.instant('Skip'),
                            ],
                            defaultId: 0,
                            cancelId: 1,
                        })
                        askRetarget = answer.response === 0
                    }
                    if (askRetarget) {
                        retargeted += this.retargetProfilesToVault(selectedPath, vaultRef)
                    }
                }
            }
        }

        await this.loadVault()

        if (imported > 0) {
            if (retargeted > 0) {
                await this.config.save()
                this.notifications.info(
                    this.translate.instant(
                        'Imported {imported} private key(s); updated {retargeted} SSH profile(s).',
                        { imported, retargeted },
                    ),
                )
            } else {
                this.notifications.info(
                    this.translate.instant(
                        'Imported {imported} private key(s) into the vault.',
                        { imported },
                    ),
                )
            }
        }
    }

    private countProfilesMatchingPath (selectedPath: string): number {
        let count = 0
        for (const profile of this.config.store.profiles ?? []) {
            if (profile.type !== 'ssh' || !Array.isArray(profile.options?.privateKeys)) {
                continue
            }
            for (const pk of profile.options.privateKeys) {
                const id = privateKeyPath(pk)
                if (id && profileKeyMatchesSelectedPath(id, selectedPath)) {
                    count++
                    break
                }
            }
        }
        return count
    }

    /** Rewrite matching privateKeys entries to vault://. Returns number of profiles updated. */
    private retargetProfilesToVault (selectedPath: string, vaultRef: string): number {
        let updated = 0
        for (const profile of this.config.store.profiles ?? []) {
            if (profile.type !== 'ssh' || !Array.isArray(profile.options?.privateKeys)) {
                continue
            }
            let changed = false
            const next: unknown[] = []
            for (const pk of profile.options.privateKeys) {
                const id = privateKeyPath(pk)
                if (id && profileKeyMatchesSelectedPath(id, selectedPath)) {
                    changed = true
                    next.push(vaultRef)
                } else {
                    next.push(typeof pk === 'string' ? pk : id ?? pk)
                }
            }
            // Deduplicate if several entries collapsed to the same vault ref
            profile.options.privateKeys = [...new Set(next as string[])]
            if (changed) {
                updated++
            }
        }
        return updated
    }

    castAny = (x: any) => x
}

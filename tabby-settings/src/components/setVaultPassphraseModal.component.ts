import { Component, ViewChild, ElementRef } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { TranslateService } from 'tabby-core'

const MIN_LENGTH = 8
/** Below this length, require mixed character classes. Longer word-style passphrases are OK. */
const COMPLEXITY_LENGTH = 16

/** @hidden */
@Component({
    templateUrl: './setVaultPassphraseModal.component.pug',
})
export class SetVaultPassphraseModalComponent {
    passphrase = ''
    passphraseConfirm = ''
    showPassphrase = false
    error: string|null = null
    success: string|null = null
    @ViewChild('input') input: ElementRef

    constructor (
        private modalInstance: NgbActiveModal,
        private translate: TranslateService,
    ) { }

    ngOnInit (): void {
        setTimeout(() => {
            this.input.nativeElement.focus()
        })
    }

    clearFeedback (): void {
        this.error = null
        this.success = null
    }

    ok (): void {
        this.success = null
        const value = this.passphrase
        const check = this.validate(value)
        if (check) {
            this.error = check
            return
        }
        if (value !== this.passphraseConfirm) {
            this.error = this.translate.instant('The two passphrases do not match.')
            return
        }
        this.error = null
        this.success = this.translate.instant('Master passphrase accepted.')
        // Brief success flash so the message is visible before the dialog closes.
        setTimeout(() => {
            this.modalInstance.close(value)
        }, 400)
    }

    cancel (): void {
        this.modalInstance.close(null)
    }

    private validate (value: string): string|null {
        if (!value) {
            return this.translate.instant('Enter a master passphrase.')
        }
        if (value.length < MIN_LENGTH) {
            return this.translate.instant(
                'Master passphrase must be at least {count} characters.',
                { count: MIN_LENGTH },
            )
        }

        const hasLower = /[a-z]/.test(value)
        const hasUpper = /[A-Z]/.test(value)
        const hasDigit = /\d/.test(value)
        const hasSymbol = /[^A-Za-z0-9]/.test(value)
        const classes = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length

        // Short passwords need mixed classes; longer word passphrases are fine.
        if (value.length < COMPLEXITY_LENGTH && classes < 3) {
            return this.translate.instant(
                'For passphrases shorter than {count} characters, use at least three of: lowercase, uppercase, numbers, symbols.',
                { count: COMPLEXITY_LENGTH },
            )
        }

        return null
    }
}

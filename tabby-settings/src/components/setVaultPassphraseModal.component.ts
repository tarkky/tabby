import { Component, ViewChild, ElementRef } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { TranslateService } from 'tabby-core'

const MIN_LENGTH = 12

/** @hidden */
@Component({
    templateUrl: './setVaultPassphraseModal.component.pug',
})
export class SetVaultPassphraseModalComponent {
    passphrase = ''
    showPassphrase = false
    error: string|null = null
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

    ok (): void {
        const value = this.passphrase ?? ''
        const check = this.validate(value)
        if (check) {
            this.error = check
            return
        }
        this.modalInstance.close(value)
    }

    cancel (): void {
        this.modalInstance.close(null)
    }

    private validate (value: string): string|null {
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

        // Long passphrases of words are OK; shorter ones need mixed character classes.
        if (value.length < 20 && classes < 3) {
            return this.translate.instant(
                'For passphrases shorter than 20 characters, use at least three of: lowercase, uppercase, numbers, symbols.',
            )
        }

        return null
    }
}

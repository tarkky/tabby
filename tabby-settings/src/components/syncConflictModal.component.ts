import { Component, Input } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { SyncConflict } from '../cloudDriveSync/syncMerge'

/** @hidden */
@Component({
    selector: 'sync-conflict-modal',
    templateUrl: './syncConflictModal.component.pug',
})
export class SyncConflictModalComponent {
    @Input() conflicts: SyncConflict[] = []
    choices: Record<string, 'local'|'remote'> = {}

    constructor (private modalInstance: NgbActiveModal) { }

    choose (id: string, choice: 'local'|'remote'): void {
        this.choices[id] = choice
    }

    allChosen (): boolean {
        return this.conflicts.every(item => this.choices[item.id] === 'local' || this.choices[item.id] === 'remote')
    }

    apply (): void {
        if (!this.allChosen()) {
            return
        }
        this.modalInstance.close(this.choices)
    }

    decideLater (): void {
        this.modalInstance.dismiss()
    }
}

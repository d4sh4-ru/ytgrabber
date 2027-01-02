import {
    ChangeDetectionStrategy,
    Component,
    ElementRef,
    EventEmitter,
    Input,
    Output,
    ViewChild,
    ViewEncapsulation,
} from '@angular/core';
import { IconComponent } from '../icon/icon.component';

/** A mobile action sheet, using the browser's modal focus and Escape handling. */
@Component({
    selector: 'app-action-sheet',
    standalone: true,
    imports: [IconComponent],
    templateUrl: './action-sheet.component.html',
    styleUrl: './action-sheet.component.scss',
    // Scoped to .action-sheet; this also styles the projected action buttons.
    encapsulation: ViewEncapsulation.None,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ActionSheetComponent {
    @Input({ required: true }) public title = '';
    @Output() public readonly closed = new EventEmitter<void>();
    @ViewChild('sheet', { static: true }) private sheet!: ElementRef<HTMLDialogElement>;

    public open(): void {
        const dialog = this.sheet.nativeElement;
        if (!dialog.open) dialog.showModal();
    }

    public close(): void {
        const dialog = this.sheet.nativeElement;
        if (dialog.open) dialog.close();
    }

    protected onBackdrop(event: MouseEvent): void {
        if (event.target === this.sheet.nativeElement) this.close();
    }
}

import { DatePipe, DecimalPipe } from '@angular/common';
import { Component, inject } from '@angular/core';
import { ExpenseStore } from './expense-store';
import { GoogleDriveSyncService } from './google-drive-sync.service';

@Component({
  imports: [DatePipe, DecimalPipe],
  selector: 'app-daily-entry-page',
  templateUrl: './daily-entry-page.html',
})
export class DailyEntryPage {
  readonly store = inject(ExpenseStore);
  readonly drive = inject(GoogleDriveSyncService);

  exportMonth(): void {
    const rows = [['Date', 'Description', 'Category', 'Amount']];
    for (const [date, expenses] of [...this.store.monthEntries()].reverse()) {
      for (const expense of expenses) {
        rows.push([
          date,
          expense.description,
          this.store.categoryLabels[expense.category],
          expense.amount.toFixed(2),
        ]);
      }
    }

    const csv = rows
      .map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(','))
      .join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `expenses-${this.store.selectedMonth()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }
}

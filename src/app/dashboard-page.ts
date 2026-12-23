import { DecimalPipe } from '@angular/common';
import { Component, inject } from '@angular/core';
import { ExpenseStore } from './expense-store';

@Component({
  imports: [DecimalPipe],
  selector: 'app-dashboard-page',
  templateUrl: './dashboard-page.html',
})
export class DashboardPage {
  readonly store = inject(ExpenseStore);

  get year(): string {
    return this.store.todayDate.slice(0, 4);
  }

  get throughDate(): string {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(
      new Date(`${this.store.todayDate}T12:00:00`),
    );
  }
}

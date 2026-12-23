import { Routes } from '@angular/router';
import { DashboardPage } from './dashboard-page';
import { DailyEntryPage } from './daily-entry-page';

export const routes: Routes = [
  { path: '', component: DailyEntryPage, title: 'Daily entry - Pocket Ledger' },
  { path: 'dashboard', component: DashboardPage, title: 'Dashboard - Pocket Ledger' },
  { path: '**', redirectTo: '' },
];

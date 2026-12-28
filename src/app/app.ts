import { Component, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';

const THEME_STORAGE_KEY = 'pocket-ledger-theme';
const THEMES = [
  { id: 'green', label: 'Green' },
  { id: 'blue', label: 'Blue' },
  { id: 'pink', label: 'Pink' },
  { id: 'purple', label: 'Purple' },
  { id: 'burgundy', label: 'Burgundy' },
] as const;

type Theme = (typeof THEMES)[number]['id'];

function isTheme(value: string | null): value is Theme {
  return THEMES.some((theme) => theme.id === value);
}

@Component({
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  selector: 'app-root',
  templateUrl: './app.html',
  host: { '[attr.data-theme]': 'theme()' },
})
export class App {
  readonly themes = THEMES;
  readonly themeError = signal<string | null>(null);
  readonly theme = signal<Theme>(this.loadTheme());

  onThemeChange(event: Event): void {
    const selectedTheme = (event.target as HTMLSelectElement).value;
    if (!isTheme(selectedTheme)) return;

    this.theme.set(selectedTheme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, selectedTheme);
      this.themeError.set(null);
    } catch {
      this.themeError.set('This theme could not be saved in this browser.');
    }
  }

  private loadTheme(): Theme {
    try {
      const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
      return isTheme(savedTheme) ? savedTheme : 'green';
    } catch {
      this.themeError.set('The saved theme could not be read from this browser.');
      return 'green';
    }
  }
}

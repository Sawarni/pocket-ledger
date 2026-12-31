# Pocket Ledger

Pocket Ledger is a small Angular expense tracker. Add one expense per line using:

```text
200 OnWatch :essential
45 Coffee :non-essential
1200 Internet bill :fees
75 Birthday gift :one-off
```

If a category is incomplete or misspelled, the daily entry form suggests a correction that can be applied with one click.

Save a day to keep it in this browser. The daily page shows monthly totals and can export a CSV. The Dashboard page shows calendar year-to-date totals by category and a month-by-month breakdown. Year-to-date includes saved entries dated January 1 through today.

Choose **Auto** in the theme selector to match the color to this month's saved spending: green through 25,000, blue through 50,000, orange through 75,000, pink through 100,000, and red above 100,000.

## Optional Google Drive sync

Drive sync keeps a small index and one JSON backup per month in a folder selected through Google Drive Picker. Local storage remains enabled as a local copy. To enable Drive sync:

1. Create a Google Cloud project and enable the **Google Drive API** and **Google Picker API**.
2. Configure the OAuth consent screen. While the app is in testing mode, add your Google account as a test user.
3. Create an OAuth client ID of type **Web application**. Add the app origin to its authorized JavaScript origins (for local development, `http://localhost:4200`).
4. Create an API key for the Picker. Restrict its website origins to your app origin and `https://docs.google.com/*` (Picker runs in a Google-hosted frame). Restrict its APIs to **Google Picker API** and **Google Drive API**.
5. Add the OAuth client ID, API key, and Cloud project number to `src/app/google-drive.config.ts`:

   ```ts
   export const GOOGLE_DRIVE_CONFIG = {
     clientId: 'YOUR_WEB_CLIENT_ID',
     apiKey: 'YOUR_RESTRICTED_API_KEY',
     appId: 'YOUR_CLOUD_PROJECT_NUMBER',
   };
   ```

These are browser credentials, not private server secrets. Restrict the API key to the required API and website origins. Never put a client secret in this Angular app.

On the Daily Entry page, choose **Choose folder & sync** and sign in to Google. On another device, use the same Google account and choose the same Drive folder to restore and sync the data. A successful connection keeps the latest saved version for each day; saving while connected also syncs automatically. If versions of the same day differ, the most recently saved version wins.

The first sync after the monthly-backup update imports the existing `pocket-ledger-data.json` backup, verifies the monthly files, then leaves the original file unchanged as a recovery copy. Upgrade all devices before syncing with the same folder: older app versions only read the original single-file format and will not see changes written to monthly files.

## Development

Install dependencies with `npm install`, then start the app with `npm start`. The app is available at `http://localhost:4200/`.

Run the production build with `npm run build` and tests with `npm test -- --watch=false`.

## CI/CD

GitHub Actions runs the tests and a production build for pull requests targeting `main` and pushes to `main`. Successful pushes to `main` are deployed to GitHub Pages. To enable deployment, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.

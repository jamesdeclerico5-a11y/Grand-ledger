# Grand Ledger — by Tinker Hollow

Free, fan-made Old School RuneScape companion, hosted on Cloudflare Workers (free plan).

## Files
- `worker.js` — live player count, wiki backup route, the forum, and the Play Store link file
- `wrangler.jsonc` — settings: forum database ID, Discord invite, Play Store assetlinks
- `package.json` — tells Cloudflare which tool to deploy with
- `public/` — the app itself, privacy policy, icons and offline support

## Setup
1. Put these files in a GitHub repository, keeping the `public` folder.
2. In Cloudflare, create a D1 database named `grand-ledger-forum` and paste its Database ID into `wrangler.jsonc`.
3. In Cloudflare, Workers & Pages → Create → Import a repository → pick the repo → Deploy.
4. In the Worker's Settings → Variables and secrets, add a Secret named `FORUM_ADMIN_KEY`. Enter the same key in the app under Settings → Forum → Admin key.

## Updating
Edit or upload files on GitHub; Cloudflare redeploys by itself in about a minute.
- Discord: put your invite in `DISCORD_INVITE` in `wrangler.jsonc`.
- Contact email: replace `[YOUR EMAIL]` in `public/privacy.html`.
- Play Store: paste PWABuilder's assetlinks.json into `ASSETLINKS` in `wrangler.jsonc` as one line.

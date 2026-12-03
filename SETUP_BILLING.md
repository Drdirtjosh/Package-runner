# I'm Still Here — Cloudflare Pages Automatic Billing Setup (3 Minutes)

Your app now runs with `_worker.js` so your ElevenLabs and Square keys stay 100% hidden on the server, and users can save a card on file for automatic $5.00 reloads ($0.15/min, capped at their chosen spending limit).

## 1. Upload the ZIP to Cloudflare Pages
1. Open Cloudflare Dashboard -> **Workers & Pages** -> **i-am-still-here**.
2. Go to **Deployments** -> **Create new deployment** and upload `im-still-here-app-v4-billing.zip` (unzipped folder or direct zip upload).

## 2. Create & Bind the KV Namespace (`ISH_KV`)
1. In Cloudflare Dashboard -> **Storage & Databases** -> **KV** -> **Create a namespace** named `ISH_KV`.
2. Go back to **i-am-still-here** -> **Settings** -> **Bindings** -> **Add** -> **KV namespace**:
   - Variable name: `ISH_KV`
   - KV namespace: `ISH_KV`

## 3. Add Environment Variables & Secrets
In **i-am-still-here** -> **Settings** -> **Variables and Secrets**, add:

| Name | Type | Value |
| :--- | :--- | :--- |
| `ELEVENLABS_API_KEY` | Secret | Your ElevenLabs API key |
| `SQUARE_ACCESS_TOKEN` | Secret | Square Production Access Token |
| `SQUARE_APP_ID` | Text | Square Application ID (`sq0idp-...`) |
| `SQUARE_LOCATION_ID` | Text | Square Location ID |
| `SQUARE_ENV` | Text | `production` (or `sandbox` for testing) |
| `VOICE_UNLOCK_PASSWORD` | Text | `drdirt` (or any password you want) |

## 4. Redeploy Once
After adding the KV binding and secrets, trigger one redeploy (or click **Retry deployment** on the latest deploy) so Cloudflare attaches the variables to `_worker.js`.

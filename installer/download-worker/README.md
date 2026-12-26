# Subwake download mirror

Deploy from this directory with Wrangler 4 using a Cloudflare account that manages the download route and existing R2 bucket. Run node --test worker.test.mjs first. Keep the public key in sync with the installed updater. Never deploy a private signing key.

Every 15 minutes the Worker checks the latest public stable GitHub release. It expects a vMAJOR.MINOR.PATCH tag, Subwake-Setup.exe with GitHub SHA-256 metadata and the matching detached .sig. It validates the publisher signature and passes the expected hash to R2 during upload. It updates stable.json last. Do not replace files under an existing tag. Preview releases remain available through GitHub.

The website uses /latest/Subwake-Setup.exe. Versioned objects cache for one day and feeds for one minute. Requests are limited to 60 per IP per minute per edge location. A global Durable Object counts uncached reads per UTC calendar month. At 8 million reads or if accounting fails, uncached installer requests redirect to GitHub and feed requests return 503 to use the client fallback. The schedule reserves at most 4,000 sync runs monthly. Above 8 GB projected bucket storage or when the listing is truncated, only signed metadata advances and missing packages use GitHub.

These thresholds cover this Worker only. Other buckets, direct R2 API access, Worker quotas and account charges are outside this counter. Keep the public r2.dev endpoint disabled. Check the GitHub release, /stable.json, the latest redirect, the versioned download hash and X-Subwake-Cache after publishing.

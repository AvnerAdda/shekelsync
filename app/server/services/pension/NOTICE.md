# Third-party notice

The provider clients in `providers/` and the helpers in `utils.js` / `models.js` are a JavaScript
port of [israeli-pension-scrapers](https://github.com/RebliNk17/israeli-pension-scrapers)
by RebliNk17, commit `037bbc6`, licensed under the Apache License 2.0
(full text: `LICENSE-israeli-pension-scrapers.txt`).

Changes from the original: rewritten in JavaScript; the interactive OTP login is split into
`startVerification` / `confirmVerification` so the code is entered once and a long-term token is
reused by later syncs; errors use stable codes; Migdal's PIN-token encryption uses Node's `crypto`
instead of shelling out to `openssl`; a failed Migdal token registration is an error; Phoenix
fails instead of returning an empty portfolio when every listing source fails.

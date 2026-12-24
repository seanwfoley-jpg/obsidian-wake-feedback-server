# Obsidian Wake feedback screenshot server

Cloudflare Worker + KV that stores tester-feedback screenshots, because
FormSubmit file attachments hang / return 500 even for a 0.2 MB image.

Flow: the website feedback form shrinks the screenshot in the browser,
uploads it here first, gets a URL back, and sends that URL as a plain text
field (`screenshot_url`) through the normal FormSubmit email. If the upload
fails, the form still submits without the image and includes a
`screenshot_note` saying so.

## Endpoints

| Route | What |
|---|---|
| `GET /health` | `{ "ok": true, "service": "obsidian-wake-feedback" }` |
| `POST /upload` | Raw image body (`Content-Type: image/jpeg|png|webp|gif`) or multipart with a `file` field. Returns `201 { id, url, contentType, size, expiresAt }`. |
| `GET /image/<id>.<ext>` | The stored image. 404 once expired/deleted. |

Rules:

- **2 MB max** per image (the form shrinks to ≤1600px JPEG first, ~0.2 MB).
- Image type is **sniffed from magic bytes**; non-images are rejected (415)
  and the served `Content-Type` is the sniffed type, with `nosniff`.
- IDs are 128-bit random hex — URLs are unguessable but public to anyone
  with the link (they arrive in Sean's feedback email).
- **30-day expiry**: KV `expirationTtl` per object, plus `createdAt` /
  `expiresAt` in KV metadata and an `X-Expires-At` response header.
- CORS: browser uploads allowed only from
  `https://obsidian-wake-studios.pages.dev` (plus localhost dev origins).

## Deploy

Same pattern as `wakefall-server` (GitHub repo + Cloudflare Builds, or CLI):

```sh
npm test            # node --test, no Cloudflare account needed
npx wrangler deploy # needs wrangler login
```

`wrangler.toml` declares the `FEEDBACK_IMAGES` KV binding without an id, so
Wrangler/Cloudflare Builds auto-provisions the namespace on first deploy.
If that doesn't happen in the dashboard flow, create a KV namespace
(Workers & Pages → KV → Create, e.g. `obsidian-wake-feedback-images`), bind
it to this Worker as `FEEDBACK_IMAGES`, and/or paste its id into
`wrangler.toml`.

Expected live URL (account subdomain `sean-w-foley.workers.dev`):

```
https://obsidian-wake-feedback.sean-w-foley.workers.dev/health
```

The website points at that URL via `FEEDBACK_UPLOAD_URL` in `feedback.html`
— if the deployed Worker URL differs, update that one constant and redeploy
the website. Until the Worker is live, uploads fail gracefully and feedback
still arrives by email without the screenshot (with a note).

Free-tier fit: Workers + KV free plan covers tester-scale traffic easily
(KV free: 1 GB storage, images auto-expire after 30 days).

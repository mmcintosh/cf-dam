# cf-dam

An open-source **digital asset manager for photographers and studios** that runs entirely in your own
**Cloudflare** account. It catalogues every photo where it already lives (on a NAS, a computer or an S3
bucket), keeps the catalogue searchable and online, and archives the originals to cheap cold storage,
such as Amazon S3 Glacier Deep Archive, so a failed disk or a stolen NAS loses nothing.

[![CI](https://github.com/mmcintosh/cf-dam/actions/workflows/ci.yml/badge.svg)](https://github.com/mmcintosh/cf-dam/actions/workflows/ci.yml)
[![Runs on](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)
[![Languages](https://img.shields.io/badge/languages-EN%20%C2%B7%20ES%20%C2%B7%20DE%20%C2%B7%20FR%20%C2%B7%20IT-4b5563)](#-five-languages)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mmcintosh/cf-dam)

> **Status: in development, no release yet.** It runs, but so far only the people building it have
> used it, and archiving has yet to run a whole night against a real bucket. It grew out of the media
> system of the [Infowall](https://infowall.ai) CMS.

## ✨ Features

- 🗂️ **Catalogue in place.** A small helper on your NAS (Docker) or computer (a desktop service on
  macOS and Windows) reads EXIF, IPTC and XMP, pulls previews from RAW files and HEIC (and video, where ffmpeg is installed), and sends
  the catalogue up. It only ever reads your photo folders.
- 🧊 **Archive to cold storage.** The helper copies originals straight to your own S3 bucket, in the
  hours you choose and at the speed you allow, and each copy says where the file was. Copies stay
  safe if a file changes or turns unreadable, and many changing at once raises an alert. Connect AWS
  without access keys: cf-dam acts as its own OIDC issuer.
- 🔁 **Lightroom stays in step.** XMP sidecars Lightroom saves are read with their photos, and saved
  again later they are read again: where Lightroom and cf-dam have both changed a photo, the newer edit
  wins, field by field, and the replaced value is kept in its history. Writing metadata back into your
  files, and a full export, are being built.
- 🔎 **Find anything.** Search in five languages that also finds other forms of a word ("barcos" finds
  "barco"), with phrases, exclusions and OR; facets for camera, lens, date, place, keyword, rating and
  colour label; a timeline and a map. Optionally **search by meaning**: "birds by the water" finds the
  heron nobody keyworded.
- 🤖 **AI review you stay in charge of.** Captions, alt text and keywords from Workers AI, kept as
  suggestions until someone accepts them.
- 🧹 **Tidy up.** Exact duplicates by checksum and look-alikes by perceptual hash, a keyword tree with
  synonyms and merges, and metadata presets.
- 🖼️ **Client delivery.** Private galleries with passwords, expiry, favourites and downloads in chosen
  sizes, with jobs and clients to tie it together.
- 🔐 **Sign-in done properly.** Passkeys, two-step sign-in, roles and permissions, API keys, an activity
  log and alerts. Built on [Better Auth](https://www.better-auth.com).
- 💾 **Your catalogue stays yours.** Daily catalogue backups you can restore into a fresh install.
- ♿ **Comfortable to use.** Light and dark, larger text, stronger contrast, an easier-to-read font, and
  room for keyboard and screen-reader use throughout.

## 🌍 Five languages

The whole interface and all 31 help articles are in **English, Español, Deutsch, Français and
Italiano**, chosen per person and matched to the browser on first visit.

Translations are checked, not hoped for. `npm run check` fails on:

- text written straight into a page instead of the catalogue (`scripts/check-i18n-literals.mjs`);
- a help article missing in any language, or translated from an older English version
  (`scripts/check-help-translations.mjs`);
- a translation whose placeholders or markup differ from English's, a plural missing a form its
  language needs, or a key with no review status (`packages/i18n/scripts/catalog-qa.mjs`).

Every translated string carries where it stands: machine, AI-reviewed (once or twice) or confirmed by
a native speaker. A key not yet translated shows in English rather than breaking the page. Staging also
offers a **pseudo-language** (`en-XA`): English accented and a third longer, so untranslated text and
layouts too tight for German stand out at a glance.

## 🧪 Testing

`npm test` runs **582 tests in 69 files** across three packages, and CI runs them on every push:

| Package | What's tested |
| --- | --- |
| `packages/api` | The API end to end against **real D1 and KV in workerd**: sign-in and passkeys, permissions, uploads, search, duplicates, AI review, galleries, archiving, Lightroom edits, backups and migrations. |
| `packages/agent` | The helper: scanning, metadata and RAW extraction, sidecars, archiving, volumes that move, and end-to-end runs against the API. |
| `packages/i18n` | The language catalogues, formatting and fallback. |

Beyond unit and integration tests:

- **A real S3 server in CI.** Storage tests run against [RustFS](https://github.com/rustfs/rustfs),
  which checks SigV4 signatures, rather than a mock.
- **Live suites** for real AWS (storage classes, Glacier restores, keyless sign-in), Workers AI and
  Cloudflare Images, run by hand with credentials (`*.live.test.ts`).
- **D1's limits, enforced.** `budget.test.ts` keeps each request under D1's per-invocation query limit
  and bound-value cap.
- **A scale test** (`packages/api/scale`) runs the real queries on a generated catalogue of
  1.4 million photos and records each slow statement's query plan.
- **The helper** is tested where it runs: its Docker image is built on every push and checked against
  a phone's HEIC photo, and the macOS installer is run on Intel and Apple silicon.
- **Secrets scanning** with gitleaks on every push.

## 🏗️ Architecture

One Cloudflare Worker serves everything:

```
Request ─▶ Hono app (src/fetch.ts, the Worker entry)
            ├─ /api/*   JSON API (packages/api)          D1 · R2 · KV · Workers AI · Queues · Vectorize
            └─ /*       Astro pages with Svelte 5 islands (src/pages)

NAS / computer ─▶ helper (packages/agent, Docker or desktop) ─▶ /api/agent, and originals ─▶ your S3 bucket
```

| Path | What it is |
| --- | --- |
| `src/` | The deployable Worker: the Hono entry, the Astro front end and the help articles |
| `packages/api` | The JSON API (Hono), its D1 migrations and its tests |
| `packages/agent` | The helper that catalogues and archives photos on a NAS or computer (Node 24, exiftool, sharp, LibRaw, ffmpeg) |
| `packages/i18n` | The five language catalogues and the code that picks and formats them |

## 🚀 Development

Requires Node 22+.

```sh
npm install
npm run dev        # Astro + API on http://localhost:4321 with local D1/R2
npm test           # all three packages
npm run check      # type checks, translation checks
```

### Search by meaning (optional)

It needs a Vectorize index in your Cloudflare account, made once:

```sh
npx wrangler vectorize create cf-dam-meaning --dimensions=1024 --metric=cosine
```

`npm run deploy` binds it when it's there (`scripts/optional-bindings.mjs`; Wrangler doesn't make
Vectorize indexes itself, so the binding can't sit in `wrangler.jsonc` without breaking new installs).
After the next deploy, the background work turns each photo's words (title, caption, keywords,
place, what the AI saw) into vectors with Workers AI, and the library offers "Search by meaning"
and each photo "More like this". Without the index both are simply absent.

### A staging copy (optional)

A second, separate cf-dam in the same Cloudflare account, for trying changes before they go live. It has
its own Worker (`cf-dam-staging`), database, bucket, KV, queue and Vectorize index, made by its first deploy
(the index once, by hand); it never sees the real archive.

```sh
npx wrangler vectorize create cf-dam-staging-meaning --dimensions=1024 --metric=cosine   # once
npm run deploy:staging
npx wrangler secret put BETTER_AUTH_SECRET --name cf-dam-staging                          # once
npx wrangler secret put SETUP_TOKEN --name cf-dam-staging                                 # once, then /setup
```

Every deploy checks it is going where you meant (`scripts/deploy-target.mjs`): a staging build won't deploy
as production, and a production build won't touch a staging resource. Keep real photos, production backups,
real storage connections and NAS helpers off staging.

## 📄 License

[Apache-2.0](LICENSE). cf-dam includes code derived from the Infowall CMS and SonicJS (MIT), place
data from GeoNames (CC BY 4.0), Google's BlazeFace face-detection model (Apache-2.0, converted to ONNX)
and ONNX Runtime (MIT); see [NOTICE](NOTICE).

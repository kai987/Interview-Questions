# Local AivisSpeech audio generation

This repository includes a local CLI for generating compact MP3s with AivisSpeech. The production website uses private Cloudflare R2 for recordings and Supabase for authentication, answers and audio metadata.

Generated audio may contain private interview answers, so `local-audio/` is excluded by `.gitignore` and must not be committed to the public repository.

## Playback priority

The website now uses this order when you press `音声で練習`:

```text
local development: local-audio/<set-slug>/q<ID>-<source-hash>.mp3
        ↓ if missing
logged-in user: read-only Worker → private R2 object under the verified user's ID
        ↓ if unavailable
retry or explicitly choose browser speech
```

Local audio is attempted on localhost / 127.0.0.1 / 0.0.0.0 / .local hosts. Serve the repository with `python3 scripts/serve_local.py --port 8000` so its Jekyll headers are expanded correctly.

## Supabase session import

Open the logged-in Interview Questions site in Chrome, then DevTools → Console:

```js
copy(localStorage.getItem('sb-qxekaaxgsugcneeumjzi-auth-token'))
```

Then:

```bash
pbpaste | python3 scripts/generate_aivis_audio.py --import-session
```

## Generate MP3 locally

```bash
python3 scripts/generate_aivis_audio.py \
  --set conglomerate-synergy-system-engineer \
  --style-id 497929760
```

Default output is mono 96 kbps MP3 under `local-audio/<set-slug>/`.

Combined mode defaults to `--answer-variant all`: full, short, and standard. Each variant uses `answer_variants[variant]` when nonempty, otherwise `answer`, matching the website. Identical effective question/answer text shares one recording. For example, a standard answer identical to the full answer produces one file for both.

New local files are named `q<ID>-<source-hash>.mp3`. AivisSpeech's WAV response is converted in memory, so the public generation command does not leave WAV files on disk.

## Generate from a trusted export without login

An explicitly supplied export can be used for local generation when the CLI session has expired:

```bash
python3 scripts/generate_aivis_audio.py \
  --set example-set \
  --input-json /absolute/private/path/interview-export.json \
  --style-id 497929760
```

The JSON shape is `{ "interview_set": { "id": 1, "slug": "example-set" }, "rows": [...] }`. Each row contains a unique positive integer `id`, string `question` and `answer`, optional `sort_order`/`set_id`, and `answer_variants` such as `{ "short": "短い回答", "standard": "標準の回答" }`.

The export must match `--set`. Input JSON never authenticates or supplies upload data: it cannot be combined with `--upload` or `--upload-only`. Keep private exports in `local-audio/` or outside the repository. Upload generated files separately without `--input-json` to revalidate them against authenticated live data.

## Generate and upload

```bash
python3 scripts/generate_aivis_audio.py \
  --set conglomerate-synergy-system-engineer \
  --style-id 497929760 \
  --upload
```

All four recording modes use the private R2 bucket `interview-questions-audio` for both `--upload` and `--upload-only`. The old `--storage-bucket interview-audio` argument is an alias for this R2 bucket. Other bucket names are rejected for this project. An R2 error stops the upload without falling back to Supabase Storage.

Sign in to the Cloudflare account that owns the private bucket. Use an installed Wrangler or run `npx wrangler@4.171.0 login` once to cache the CLI and authorize it. Confirm the account with `npx wrangler@4.171.0 whoami`. If you have multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` in your local shell. The uploader uses Wrangler with `--remote`, then reads the bytes through the authenticated Worker before registering metadata. A failed check stops publication.

New recordings use this private R2 path:

```text
interview-questions-audio/<your-user-id>/<set-slug>/q<ID>-<source-hash>-<audio-sha256>.mp3
```

## Upload existing files only

```bash
python3 scripts/generate_aivis_audio.py \
  --set conglomerate-synergy-system-engineer \
  --upload-only
```

`--upload-only` uses the existing `manifest.json` and does not run synthesis or conversion. It does use ffprobe to measure the final MP3. It rereads authenticated live questions/variants and accepts only matching source and byte hashes. Missing or stale variants are reported and skipped; no matching files is an error.

## Useful options

```text
--sort-order 1        only one question in the current set
--question-id 44      only one global DB question ID
--mode combined       q44-<source-hash>.mp3 (default; website playback uses this)
--mode split          q44-question.mp3 + q44-answer.mp3
--answer-variant all  all distinct effective answers (combined default)
--answer-variant short / standard / full   only the selected answer length
--mp3-bitrate 128k    change MP3 bitrate
--overwrite           regenerate unchanged files
```

Auxiliary `split`, `question`, and `answer` modes keep their original local filenames and accept only the full variant. Their R2 paths use the SHA-256 of each part’s UTF-8 script, including its spoken label, as the source hash. This lets separate and split exports of the same part share a key when the audio bytes match. Only combined recordings update website playback metadata.

## Privacy

Keep `local-audio/` gitignored. Keep R2 public access disabled. The Worker accepts only signed-in reads and derives the user folder from the verified Supabase token. Existing migrated objects keep their original paths. Online playback always uses R2, even on older links with `?audio=supabase`. Back up the R2 bucket together with the corresponding Supabase metadata. Auxiliary exports have no website references, so check them separately before cleanup. Independent installations using a different Supabase project retain their own storage settings.

## Answer revision verification

Combined recordings use SHA-256 of the exact UTF-8 `question + "\n" + effective_answer` as the source hash. Whitespace cleanup applies only to synthesis, not revision checking. The manifest records `source_hash`, `audio_sha256`, `duration_seconds`, the generation settings hash, and an `answer_variants` list of aliases sharing this file.

After uploads, the CLI rereads current text and existing metadata, rejects changed text, then registers each matching variant in `interview_private_content.audio_variants`:

```json
{
  "short": {
    "audio_text_hash": "<source-hash>",
    "audio_sha256": "<MP3-byte-hash>",
    "duration_seconds": 28.392
  }
}
```

Unrelated variant metadata is preserved. Every current variant sharing an uploaded source hash receives the same metadata, including single-variant uploads: a new voice or encoding replaces their shared object bytes. When `full` is among those variants, the older flat `audio_text_hash` and `duration_seconds` fields are synchronized. Metadata registration must return one confirmed matching row; an empty update is an error.

Unchanged recordings are reused only when the source, generation settings and final bytes all match. A verified legacy `q<ID>.mp3` can seed the versioned local filename and upload under the versioned remote name. Old audio is not deleted automatically.

Generation, verified reuse, and upload all measure the final file with `ffprobe` (included with FFmpeg); WAV duration uses sample frames. Stored estimates are not trusted. The page displays the selected variant's saved total without downloading or probing audio. Missing duration shows `--:--` until playback metadata is available. Playback metadata calibrates the saved value. Browser speech has no known total and cannot be seeked.

To measure existing local audio without synthesis, login, or upload:

```bash
python3 scripts/backfill_audio_durations.py --dry-run
python3 scripts/backfill_audio_durations.py
```

This updates manifests only. To register a verified recording and its duration in Supabase, use the existing `--upload-only` flow. The `duration_seconds` schema addition is documented in README. The September 13 backfill registered durations only for existing database audio hashes that matched the local MP3 bytes and current answer; it did not regenerate or upload recordings.

Duration checks: `python3 -m unittest discover -s tests -p 'test_*.py'`.

Older verified recordings can retain the registration format `legacy:<source-hash>:<audio-sha256>` and their old filename. The browser verifies both current text and downloaded bytes. New uploads use the versioned filename for every answer length. Variants without a matching recording use browser speech; full audio is never played for different short/standard text.

## Read-only Rust audio audit

Before regeneration or upload, the optional [Rust audit CLI](tools/interview-audio-audit/README.md) can check local manifest and file integrity, measure WAV/MP3 durations, identify duplicate bytes and plan coverage against a private local export. It never modifies audio, authenticates, or uploads. The Python generation/upload path and its generation hash checks remain unchanged.

#!/usr/bin/env python3
"""Passwordless launcher for the local AivisSpeech interview-audio CLI.

The browser session is imported once from Supabase localStorage. Only the short-lived
access token is stored locally; the browser refresh token is deliberately NOT stored
or rotated by this CLI, so command-line use cannot disturb the browser's session.

AivisSpeech returns WAV audio. This launcher converts that WAV data in memory with
ffmpeg and writes compact mono MP3 files by default, so no intermediate WAV files are
saved to disk. All project recordings go to private R2. Only combined recordings
are registered as website playback variants in Supabase.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import _generate_aivis_audio_core as core

PROJECT_REF = "qxekaaxgsugcneeumjzi"
STORAGE_KEY = f"sb-{PROJECT_REF}-auth-token"
DEFAULT_SESSION_FILE = Path("~/.config/interview-questions/supabase-session.json").expanduser()
DEFAULT_MP3_BITRATE = os.environ.get("AIVIS_MP3_BITRATE", "96k")
DEFAULT_STORAGE_BUCKET = "interview-audio"
R2_BUCKET = "interview-questions-audio"
AUDIO_WORKER = "https://interview-questions-audio.kai987.workers.dev"
SESSION_FILE = DEFAULT_SESSION_FILE


def find_ca_bundle() -> str | None:
    """Find a trusted CA bundle without disabling TLS verification."""
    env_path = os.environ.get("SSL_CERT_FILE")
    if env_path and Path(env_path).expanduser().is_file():
        return str(Path(env_path).expanduser())

    try:
        import certifi  # type: ignore

        certifi_path = certifi.where()
        if certifi_path and Path(certifi_path).is_file():
            return certifi_path
    except ImportError:
        pass

    candidates = [
        "/etc/ssl/cert.pem",
        "/opt/homebrew/etc/openssl@3/cert.pem",
        "/opt/homebrew/etc/openssl/cert.pem",
        "/usr/local/etc/openssl@3/cert.pem",
        "/usr/local/etc/openssl/cert.pem",
    ]
    for candidate in candidates:
        if Path(candidate).is_file():
            return candidate
    return None


def configure_ssl() -> str:
    """Make urllib use a verified CA bundle that works reliably on macOS."""
    ca_bundle = find_ca_bundle()
    context = ssl.create_default_context(cafile=ca_bundle) if ca_bundle else ssl.create_default_context()
    original_urlopen = core.urlopen

    def verified_urlopen(url: Any, *args: Any, **kwargs: Any) -> Any:
        target = getattr(url, "full_url", str(url))
        if str(target).startswith("https://"):
            kwargs.setdefault("context", context)
        return original_urlopen(url, *args, **kwargs)

    core.urlopen = verified_urlopen
    return ca_bundle or "Python default certificate store"


def configure_mp3_output(bitrate: str) -> None:
    """Convert AivisSpeech WAV bytes to mono MP3 without writing a temporary WAV."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise core.CliError(
            "ffmpeg was not found. Install it first, for example:\n"
            "  brew install ffmpeg"
        )

    original_synthesize = core.synthesize
    original_target_texts = core.target_texts
    original_generation_hash = core.generation_hash

    def mp3_target_texts(row: dict[str, Any], mode: str) -> list[tuple[str, str]]:
        targets = original_target_texts(row, mode)
        return [
            ((filename[:-4] + ".mp3") if filename.lower().endswith(".wav") else filename, text)
            for filename, text in targets
        ]

    def mp3_synthesize(
        engine_url: str,
        style_id: int,
        text: str,
        *,
        speed_scale: float,
        pitch_scale: float,
        intonation_scale: float,
        volume_scale: float,
    ) -> bytes:
        wav_data = original_synthesize(
            engine_url,
            style_id,
            text,
            speed_scale=speed_scale,
            pitch_scale=pitch_scale,
            intonation_scale=intonation_scale,
            volume_scale=volume_scale,
        )

        process = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "wav",
                "-i",
                "pipe:0",
                "-vn",
                "-ac",
                "1",
                "-codec:a",
                "libmp3lame",
                "-b:a",
                bitrate,
                "-f",
                "mp3",
                "pipe:1",
            ],
            input=wav_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        if process.returncode != 0:
            detail = process.stderr.decode("utf-8", errors="replace").strip()
            raise core.CliError(f"ffmpeg MP3 conversion failed:\n{detail}")
        if not process.stdout:
            raise core.CliError("ffmpeg returned an empty MP3 file.")
        return process.stdout

    def mp3_generation_hash(
        text: str,
        *,
        style_id: int,
        speed_scale: float,
        pitch_scale: float,
        intonation_scale: float,
        volume_scale: float,
    ) -> str:
        base_hash = original_generation_hash(
            text,
            style_id=style_id,
            speed_scale=speed_scale,
            pitch_scale=pitch_scale,
            intonation_scale=intonation_scale,
            volume_scale=volume_scale,
        )
        return hashlib.sha256(f"{base_hash}|mp3|mono|{bitrate}".encode("utf-8")).hexdigest()

    core.target_texts = mp3_target_texts
    core.synthesize = mp3_synthesize
    core.generation_hash = mp3_generation_hash


def jwt_payload(access_token: str) -> dict[str, Any]:
    try:
        payload = access_token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        value = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")).decode("utf-8"))
        return value if isinstance(value, dict) else {}
    except (IndexError, ValueError, TypeError, json.JSONDecodeError):
        return {}


def jwt_exp(access_token: str) -> int | None:
    value = jwt_payload(access_token).get("exp")
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def jwt_subject(access_token: str) -> str | None:
    value = jwt_payload(access_token).get("sub")
    return str(value).strip() if value else None


def normalize_browser_session(value: Any) -> dict[str, Any]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError as error:
            raise core.CliError("The imported browser session is not valid JSON.") from error

    if not isinstance(value, dict):
        raise core.CliError("The imported browser session must be a JSON object.")

    if isinstance(value.get("session"), dict):
        value = value["session"]
    elif isinstance(value.get("currentSession"), dict):
        value = value["currentSession"]

    access_token = str(value.get("access_token") or "").strip()
    if not access_token:
        raise core.CliError("No access_token was found in the imported browser session.")

    safe_session: dict[str, Any] = {
        "access_token": access_token,
        "expires_at": value.get("expires_at") or jwt_exp(access_token),
    }
    user = value.get("user")
    if isinstance(user, dict):
        safe_session["user"] = {
            key: user.get(key)
            for key in ("id", "email")
            if user.get(key) is not None
        }
    return safe_session


def save_session(path: Path, session: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(session, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass


def import_session_from_stdin(path: Path) -> int:
    raw = sys.stdin.read().strip()
    if not raw:
        raise core.CliError(
            "No session JSON was received on stdin. Copy the browser session first, then pipe pbpaste into this command."
        )
    try:
        value: Any = json.loads(raw)
    except json.JSONDecodeError as error:
        raise core.CliError("stdin does not contain valid Supabase session JSON.") from error

    session = normalize_browser_session(value)
    save_session(path, session)
    exp = session.get("expires_at")
    remaining = int(exp - time.time()) if isinstance(exp, (int, float)) else None
    email = ((session.get("user") or {}).get("email") if isinstance(session.get("user"), dict) else None)
    print(f"Saved passwordless Supabase access token to: {path}")
    if email:
        print(f"User: {email}")
    if remaining is not None:
        print(f"Token remaining: about {max(remaining, 0) // 60} minutes")
    print("The browser refresh token was not stored.")
    return 0


def passwordless_get_supabase_token(url: str, key: str, access_token: str | None) -> str:
    if access_token:
        return access_token

    path = SESSION_FILE
    if not path.exists():
        raise core.CliError(
            "No local Supabase session was found.\n\n"
            "One-time import:\n"
            f"  1. Open the logged-in Interview Questions site in Chrome.\n"
            f"  2. DevTools Console: copy(localStorage.getItem('{STORAGE_KEY}'))\n"
            "  3. Terminal: pbpaste | python3 scripts/generate_aivis_audio.py --import-session\n\n"
            "No Supabase password is required."
        )

    try:
        session = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise core.CliError(f"Could not read local session file: {path}") from error

    token = str((session or {}).get("access_token") or "").strip()
    if not token:
        raise core.CliError(f"No access_token is stored in: {path}")

    exp = (session or {}).get("expires_at") or jwt_exp(token)
    if isinstance(exp, (int, float)) and exp <= time.time() + 30:
        raise core.CliError(
            "The imported Supabase access token has expired.\n"
            "Re-import the current browser session (no password required):\n"
            f"  DevTools Console: copy(localStorage.getItem('{STORAGE_KEY}'))\n"
            "  Terminal: pbpaste | python3 scripts/generate_aivis_audio.py --import-session"
        )
    return token


def uses_r2(supabase_url: str, bucket: str) -> bool:
    """Keep this project's audio on R2, including callers using the old bucket name."""
    if urlsplit(supabase_url).hostname == f"{PROJECT_REF}.supabase.co":
        if bucket not in (DEFAULT_STORAGE_BUCKET, R2_BUCKET):
            raise core.CliError(f"This project only uploads audio to the private R2 bucket {R2_BUCKET}.")
        return True
    if bucket == R2_BUCKET:
        raise core.CliError("Cannot use this project's R2 bucket with another Supabase project.")
    return False


def upload_r2_mp3(object_path: str, data: bytes, access_token: str) -> None:
    # The local operator writes via Wrangler. The browser Worker stays read-only.
    owner, _, relative = object_path.partition("/")
    if (owner != jwt_subject(access_token)
            or not re.fullmatch(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", owner)
            or not re.fullmatch(r"[A-Za-z0-9_-]+/q[1-9]\d*-[a-f0-9]{64}-[a-f0-9]{64}\.mp3", relative)
            or not relative.endswith("-" + hashlib.sha256(data).hexdigest() + ".mp3")):
        raise core.CliError("Invalid R2 owner, recording path or MP3 digest.")

    executable = shutil.which("wrangler")
    command = [executable] if executable else ["npx", "--offline", "--yes", "wrangler@4.171.0"]
    try:
        subprocess.run(
            [*command, "r2", "object", "put", f"{R2_BUCKET}/{object_path}", "--remote", "--pipe",
             "--content-type", "audio/mpeg", "--cache-control", "private, no-store"],
            input=data, capture_output=True, check=True, timeout=180,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise core.CliError("R2 upload failed. Check Wrangler login and the selected Cloudflare account.") from exc
    # Exercise the same signed-in read path used by the site before publishing metadata.
    downloaded = core.http_request(
        f"{AUDIO_WORKER}/audio/{relative}", headers={"Authorization": f"Bearer {access_token}"},
        timeout=90, expect_json=False,
    )
    if downloaded != data:
        raise core.CliError("R2 read-back differs from the local MP3. No metadata was registered.")


def upload_mp3(
    *,
    supabase_url: str,
    supabase_key: str,
    access_token: str,
    bucket: str,
    object_path: str,
    file_path: Path,
    expected_sha256: str | None = None,
) -> None:
    data = file_path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if expected_sha256 and digest != expected_sha256:
        raise core.CliError(f"Audio changed before upload: {file_path.name}. Generate it again before uploading.")
    if uses_r2(supabase_url, bucket):
        return upload_r2_mp3(object_path, data, access_token)
    # Keep independent installations separate from this project's private R2 bucket.
    encoded_path = "/".join(quote(part, safe="") for part in object_path.split("/"))
    url = f"{supabase_url.rstrip('/')}/storage/v1/object/{quote(bucket, safe='')}/{encoded_path}"
    request = core.Request(
        url,
        data=data,
        method="POST",
        headers={
            "apikey": supabase_key,
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "audio/mpeg",
            "cache-control": "3600",
            "x-upsert": "false",
        },
    )
    try:
        with core.urlopen(request, timeout=180.0) as response:
            response.read()
    except core.HTTPError as error:
        # A retry can find an object uploaded by a previous interrupted run.
        # Never overwrite it: accept it only after verifying the complete bytes.
        if error.code not in (400, 409):
            raise core.CliError(f"Storage upload failed for {file_path.name}: HTTP {error.code}") from error
    except core.URLError as error:
        raise core.CliError(f"Storage upload failed for {file_path.name}: {error.reason}") from error
    downloaded = core.http_request(
        f"{supabase_url.rstrip('/')}/storage/v1/object/authenticated/{quote(bucket, safe='')}/{encoded_path}",
        headers={"apikey": supabase_key, "Authorization": f"Bearer {access_token}", "Cache-Control": "no-cache"},
        timeout=180.0, expect_json=False,
    )
    if not isinstance(downloaded, bytes) or len(downloaded) != len(data) or hashlib.sha256(downloaded).hexdigest() != digest:
        raise core.CliError(f"Uploaded audio verification failed: {file_path.name}. No metadata was registered.")


def register_audio_variants(args: argparse.Namespace, access_token: str, user_id: str,
                            registrations: dict[int, dict[str, Any]]) -> None:
    """Compare-and-swap each row, merging only our variants into its latest state.

    Requires the database's BEFORE UPDATE trigger to advance updated_at for every
    writer. Immutable objects remain safe to reuse after a conflict or partial run.
    Every attempt rechecks source text; an edited answer is never silently accepted.
    """
    _, latest_rows = core.load_interview_set(args.supabase_url, args.supabase_key, access_token, args.set_slug)
    latest = {int(row["id"]): row for row in latest_rows}
    # Check all rows before beginning registration, so known stale input fails early.
    for qid, by_variant in registrations.items():
        row = latest.get(qid)
        if not row or any(core.source_hash(row, name) != value["audio_text_hash"] for name, value in by_variant.items()):
            raise core.CliError(f"Question {qid} changed during upload; audio metadata was not registered. Generate current audio again.")
    for qid, by_variant in registrations.items():
        for attempt in range(3):
            row = latest.get(qid)
            if not row or any(core.source_hash(row, name) != value["audio_text_hash"] for name, value in by_variant.items()):
                raise core.CliError(f"Question {qid} changed during upload; audio metadata was not registered. Generate current audio again.")
            if not isinstance(row.get("updated_at"), str) or not row["updated_at"]:
                raise core.CliError(f"Question {qid} has no update version; safe audio registration is unavailable.")
            existing = row.get("audio_variants")
            merged = {**(existing if isinstance(existing, dict) else {}), **by_variant}
            payload = {"audio_variants": merged}
            if "full" in by_variant:
                payload.update({"audio_text_hash": by_variant["full"]["audio_text_hash"], "duration_seconds": by_variant["full"]["duration_seconds"]})
            saved = core.http_request(
                core.api_url(args.supabase_url, '/rest/v1/interview_private_content', {
                    'user_id': f'eq.{user_id}', 'question_id': f"eq.{qid}", 'updated_at': f"eq.{row['updated_at']}"}),
                method='PATCH', headers={'apikey': args.supabase_key, 'Authorization': f'Bearer {access_token}', 'Prefer': 'return=representation'},
                json_body=payload,
            )
            if isinstance(saved, list) and len(saved) == 1 and saved[0].get("question_id") == qid:
                break
            if saved != []:
                raise core.CliError(f"Audio files uploaded, but metadata registration for question {qid} was not confirmed.")
            if attempt == 2:
                raise core.CliError(f"Audio files uploaded, but metadata registration for question {qid} was not confirmed after concurrent changes. Retry --upload-only.")
            _, latest_rows = core.load_interview_set(args.supabase_url, args.supabase_key, access_token, args.set_slug)
            latest = {int(value["id"]): value for value in latest_rows}


def filename_matches_mode(filename: str, mode: str) -> bool:
    if mode == "combined":
        return bool(re.fullmatch(r"q\d+(?:-[a-f0-9]{64})?\.mp3", filename))
    if mode == "split":
        return bool(re.fullmatch(r"q\d+-(question|answer)\.mp3", filename))
    if mode == "question":
        return bool(re.fullmatch(r"q\d+-question\.mp3", filename))
    if mode == "answer":
        return bool(re.fullmatch(r"q\d+-answer\.mp3", filename))
    return False


def upload_local_audio(
    args: argparse.Namespace,
    *,
    access_token: str,
    bucket: str,
) -> int:
    if not args.set_slug:
        raise core.CliError("--set is required for Storage upload.")
    core.validate_set_slug(args.set_slug)
    if getattr(args, "input_json", None):
        raise core.CliError("Upload requires authenticated live data, not --input-json.")
    r2 = uses_r2(args.supabase_url, bucket)
    variant = core.selected_answer_variant(args)

    user_id = jwt_subject(access_token)
    if not user_id:
        raise core.CliError("Could not determine the authenticated user ID from the Supabase access token.")

    set_dir = Path(args.output_dir).expanduser().resolve() / args.set_slug
    manifest_path = set_dir / "manifest.json"
    if not manifest_path.exists():
        raise core.CliError(f"Audio manifest was not found: {manifest_path}")

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise core.CliError(f"Could not read audio manifest: {manifest_path}") from error

    _, current_rows = core.load_interview_set(args.supabase_url, args.supabase_key, access_token, args.set_slug)
    selected = core.select_questions(current_rows, args)
    entries = []
    durations_changed = False
    for row in selected:
        qid = int(row["id"])
        for target in core.audio_targets(row, args.mode, variant):
            versioned = Path(target["filename"]).with_suffix(".mp3").name
            names = [versioned, f"q{qid}.mp3"] if args.mode == "combined" else [versioned]
            match = None
            for filename in names:
                metadata = (manifest.get("files") or {}).get(filename)
                path = set_dir / filename
                if not isinstance(metadata, dict) or not path.is_file():
                    continue
                if metadata.get("question_id") != qid or metadata.get("source_hash") != target["source_hash"]:
                    continue
                if metadata.get("audio_sha256") != hashlib.sha256(path.read_bytes()).hexdigest():
                    raise core.CliError(f"Audio bytes do not match the manifest: {filename}. Generate it again before uploading.")
                match = (filename, metadata)
                break
            if match is None:
                print(f"SKIP  q{qid} {'/'.join(target['answer_variants'])}: no verified audio for the current text")
                continue
            filename, metadata = match
            # Never trust a stored/estimated duration over the final MP3 bytes.
            measured = core.audio_duration_seconds(set_dir / filename)
            durations_changed |= metadata.get("duration_seconds") != measured
            metadata["duration_seconds"] = measured
            entries.append((row, target, filename, versioned, metadata))
    if not entries:
        raise core.CliError("No verified MP3 matches the current answers and upload filters. Generate audio first.")
    if durations_changed:
        core.save_manifest(manifest_path, manifest)
    print(f"Storage bucket: {R2_BUCKET if r2 else bucket}")
    print(f"Upload files: {len(entries)}")
    uploaded = 0
    registrations: dict[int, dict[str, Any]] = {}
    for row, target, filename, versioned, metadata in entries:
        file_path = set_dir / filename
        # Text identity and byte identity are separate: changing a voice must not
        # replace an object still referenced by the live page.
        stem = Path(versioned).stem
        if r2 and args.mode != "combined":
            # Auxiliary files share a manifest source hash. Hash the individual
            # script (including its spoken label) for the Worker's versioned path.
            part_hash = hashlib.sha256(target["text"].encode("utf-8")).hexdigest()
            stem = f"q{row['id']}-{part_hash}"
        remote_name = f"{stem}-{metadata['audio_sha256']}.mp3"
        object_path = f"{user_id}/{args.set_slug}/{remote_name}"
        print(f"UPLOAD {filename} -> {object_path}")
        upload_mp3(
            supabase_url=args.supabase_url,
            supabase_key=args.supabase_key,
            access_token=access_token,
            bucket=bucket,
            object_path=object_path,
            file_path=file_path,
            expected_sha256=metadata["audio_sha256"],
        )
        if args.mode == "combined" and (r2 or bucket == DEFAULT_STORAGE_BUCKET):
            by_variant = registrations.setdefault(int(row["id"]), {})
            # Equal-text variants share this immutable object. Move every alias
            # together when a new voice or encoding changes its byte identity.
            for name in core.ANSWER_VARIANTS:
                if core.source_hash(row, name) != target["source_hash"]:
                    continue
                by_variant[name] = {"audio_text_hash": target["source_hash"], "audio_sha256": metadata["audio_sha256"],
                                    "duration_seconds": metadata["duration_seconds"], "object_path": object_path}
        uploaded += 1

    if registrations:
        register_audio_variants(args, access_token, user_id, registrations)

    print(f"Upload complete. Uploaded: {uploaded}")
    return uploaded


def launcher_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--import-session", action="store_true")
    parser.add_argument("--ssl-info", action="store_true")
    parser.add_argument("--mp3-bitrate", default=DEFAULT_MP3_BITRATE)
    parser.add_argument("--upload", action="store_true", help="Upload all project recording modes to private R2.")
    parser.add_argument("--upload-only", action="store_true", help="Upload existing MP3 files without running AivisSpeech.")
    parser.add_argument("--storage-bucket", default=DEFAULT_STORAGE_BUCKET,
                        help=f"Project uploads use {R2_BUCKET} on R2. The former bucket name is an alias.")
    parser.add_argument(
        "--session-file",
        default=os.environ.get("INTERVIEW_SUPABASE_SESSION_FILE", str(DEFAULT_SESSION_FILE)),
    )
    return parser


def main() -> int:
    global SESSION_FILE
    launcher_args, remaining = launcher_parser().parse_known_args()
    SESSION_FILE = Path(launcher_args.session_file).expanduser().resolve()

    ca_source = configure_ssl()
    if launcher_args.ssl_info:
        print(f"TLS CA bundle: {ca_source}")
        return 0

    if launcher_args.import_session:
        if remaining:
            raise core.CliError(f"Unexpected arguments with --import-session: {' '.join(remaining)}")
        return import_session_from_stdin(SESSION_FILE)

    core_args = core.build_parser().parse_args(remaining)
    core.get_supabase_token = passwordless_get_supabase_token

    if core_args.input_json and (launcher_args.upload or launcher_args.upload_only):
        raise core.CliError("--input-json is for local generation only. Upload separately without --input-json to revalidate authenticated live data.")

    if launcher_args.upload_only:
        token = passwordless_get_supabase_token(core_args.supabase_url, core_args.supabase_key, core_args.access_token)
        upload_local_audio(core_args, access_token=token, bucket=launcher_args.storage_bucket)
        return 0

    if launcher_args.upload and core_args.dry_run:
        raise core.CliError("--upload cannot be combined with --dry-run.")

    configure_mp3_output(launcher_args.mp3_bitrate)
    sys.argv = [sys.argv[0], *remaining]
    result = core.main()

    if result == 0 and launcher_args.upload:
        token = passwordless_get_supabase_token(core_args.supabase_url, core_args.supabase_key, core_args.access_token)
        upload_local_audio(core_args, access_token=token, bucket=launcher_args.storage_bucket)
    return result


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        raise SystemExit(130)
    except core.CliError as error:
        message = str(error)
        if "CERTIFICATE_VERIFY_FAILED" in message:
            message += (
                "\n\nmacOS certificate fix:\n"
                "  python3 -m pip install --upgrade certifi\n"
                "Then run the command again. You can inspect the selected CA bundle with:\n"
                "  python3 scripts/generate_aivis_audio.py --ssl-info"
            )
        print(f"Error: {message}", file=sys.stderr)
        raise SystemExit(1)

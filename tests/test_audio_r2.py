import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import _generate_aivis_audio_launcher as launcher

core = launcher.core


class R2UploadTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.owner = "11111111-1111-4111-8111-111111111111"
        self.data = b"test mp3 content"
        self.digest = hashlib.sha256(self.data).hexdigest()
        self.name = f"q1-{'a' * 64}-{self.digest}.mp3"
        self.path = Path(temp.name) / self.name
        self.path.write_bytes(self.data)
        self.params = dict(supabase_url=core.DEFAULT_SUPABASE_URL, supabase_key="test-key",
                           access_token="test-token", bucket=launcher.DEFAULT_STORAGE_BUCKET,
                           object_path=f"{self.owner}/demo/{self.name}", file_path=self.path,
                           expected_sha256=self.digest)
        for target, name, value in [
            (launcher, "jwt_subject", self.owner),
            (launcher.shutil, "which", "/test/wrangler"),
            (launcher.subprocess, "run", None),
            (core, "http_request", self.data),
            (core, "urlopen", None),
        ]:
            mock = patch.object(target, name, return_value=value)
            setattr(self, "put" if name == "run" else name, mock.start())
            self.addCleanup(mock.stop)

    def test_website_put_uses_private_r2_and_verifies_through_worker(self):
        launcher.upload_mp3(**self.params)
        command = self.put.call_args.args[0]
        self.assertEqual(command[:4], ["/test/wrangler", "r2", "object", "put"])
        self.assertEqual(command[4], "interview-questions-audio/" + self.params["object_path"])
        self.assertIn("--remote", command)
        self.assertIn("--pipe", command)
        self.assertNotIn("test-token", command)
        self.assertEqual(self.put.call_args.kwargs["input"], self.data)
        self.http_request.assert_called_once_with(
            "https://interview-questions-audio.kai987.workers.dev/audio/demo/" + self.name,
            headers={"Authorization": "Bearer test-token"}, timeout=90, expect_json=False)
        self.urlopen.assert_not_called()

    def test_all_project_modes_use_r2_and_only_combined_registers_playback(self):
        row = {"id": 1, "question": "質問文", "answer": "回答文"}
        directory = self.path.parent / "demo"
        directory.mkdir()
        source = core.source_hash(row)
        names = [f"q1-{source}.mp3", "q1-question.mp3", "q1-answer.mp3"]
        for name in names:
            (directory / name).write_bytes(self.data)
        core.save_manifest(directory / "manifest.json", {"files": {
            name: {"question_id": 1, "source_hash": source, "audio_sha256": self.digest}
            for name in names
        }})
        question = hashlib.sha256("質問。質問文".encode()).hexdigest()
        answer = hashlib.sha256("回答例。回答文".encode()).hexdigest()
        modes = {"combined": [source], "question": [question], "answer": [answer], "split": [question, answer]}
        for mode, parts in modes.items():
            args = core.build_parser().parse_args([
                "--set", "demo", "--mode", mode, "--output-dir", str(directory.parent),
                "--supabase-url", core.DEFAULT_SUPABASE_URL,
            ])
            for bucket in (launcher.DEFAULT_STORAGE_BUCKET, launcher.R2_BUCKET):
                with self.subTest(mode=mode, bucket=bucket), patch.object(
                    core, "load_interview_set", return_value=({}, [row])
                ), patch.object(core, "audio_duration_seconds", return_value=2.0), patch.object(
                    launcher, "register_audio_variants"
                ) as register:
                    self.put.reset_mock()
                    self.http_request.reset_mock()
                    count = launcher.upload_local_audio(args, access_token="test-token", bucket=bucket)
                    self.assertEqual(count, len(parts))
                    keys = [f"demo/q1-{part}-{self.digest}.mp3" for part in parts]
                    self.assertEqual([call.args[0][4] for call in self.put.call_args_list],
                                     [f"{launcher.R2_BUCKET}/{self.owner}/{key}" for key in keys])
                    self.assertEqual([call.args[0] for call in self.http_request.call_args_list],
                                     [f"{launcher.AUDIO_WORKER}/audio/{key}" for key in keys])
                    if mode == "combined":
                        register.assert_called_once()
                        self.assertEqual(register.call_args.args[3][1]["full"]["object_path"],
                                         f"{self.owner}/{keys[0]}")
                    else:
                        register.assert_not_called()
                    self.urlopen.assert_not_called()

    def test_project_cannot_be_redirected_to_another_storage_bucket(self):
        for url, bucket in [(core.DEFAULT_SUPABASE_URL + "/", "other"),
                            ("https://example.test", launcher.R2_BUCKET)]:
            with self.subTest(bucket=bucket), self.assertRaises(core.CliError):
                launcher.upload_mp3(**{**self.params, "supabase_url": url, "bucket": bucket})
        self.put.assert_not_called()
        self.urlopen.assert_not_called()

    def test_upload_owner_and_digest_are_checked_before_writing(self):
        for bad in [self.params["object_path"].replace(self.owner, "2" * 36),
                    self.params["object_path"].replace(self.digest, "0" * 64)]:
            with self.assertRaises(core.CliError):
                launcher.upload_mp3(**{**self.params, "object_path": bad})
        self.put.assert_not_called()
        self.urlopen.assert_not_called()

    def test_mismatched_read_or_failed_upload_never_uses_old_bucket(self):
        self.http_request.return_value = b"wrong"
        with self.assertRaisesRegex(core.CliError, 'read-back'):
            launcher.upload_mp3(**self.params)
        self.put.side_effect = subprocess.CalledProcessError(1, "wrangler")
        with self.assertRaisesRegex(core.CliError, 'R2 upload failed'):
            launcher.upload_mp3(**self.params)
        self.urlopen.assert_not_called()

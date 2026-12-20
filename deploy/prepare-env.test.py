import importlib.util
import json
from unittest.mock import patch
import os
from pathlib import Path
import stat
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("prepare_env", Path(__file__).with_name("prepare-env.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PrepareEnvTest(unittest.TestCase):
    def test_dotenv_preserves_compose_literal(self):
        self.assertEqual(module.dotenv({"KEY": "token$literal #text"}), "KEY='token$literal #text'\n")

    def test_rejects_invalid_without_disclosing_value(self):
        for value in ("private\nsecret", "'secret", "", None):
            with self.assertRaisesRegex(ValueError, "^Missing or unsupported value for KEY$"):
                module.dotenv({"KEY": value})

    def test_push_key_is_optional_and_forwarded_to_the_private_environment(self):
        args = ["prepare-env", "--secret-arn", "secret", "--region", "ap-south-1", "--browser-id", "id",
                "--artifacts-bucket", "files", "--rivet-bucket", "rivet", "--log-group", "logs",
                "--public-origin", "https://loomy.example.com",
                "--cognito-user-pool-id", "ap-south-1_abc", "--cognito-client-id", "client123",
                "--cognito-domain", "loomy.auth.ap-south-1.amazoncognito.com",
                "--users-table", "loomy-pilot-users"]
        secret = {name: "fixture" for name in module.REQUIRED_SECRET_KEYS}
        with patch("sys.argv", args), patch.object(module.subprocess, "run") as fetch, patch.object(module, "write_private") as write:
            fetch.return_value.stdout = json.dumps(secret)
            module.main()
            rendered = write.call_args.args[1]
            self.assertNotIn("VAPID", rendered)
            self.assertIn("LOOMY_AUTH_MODE='cognito'", rendered)
            self.assertIn("LOOMY_MODEL_PROVIDER='bedrock'", rendered)
            self.assertIn("LOOMY_TOOL_PROVIDER='none'", rendered)
            self.assertIn("LOOMY_USERS_TABLE='loomy-pilot-users'", rendered)
            self.assertIn("LOOMY_DEFAULT_FREE_TOKENS='25000'", rendered)
            secret["SARVAM_DICTATION_API_KEY"] = "voice-test"
            fetch.return_value.stdout = json.dumps(secret)
            module.main()
            voice = write.call_args.args[1]
            self.assertIn("LOOMY_MODEL_PROVIDER='bedrock'", voice)
            self.assertIn("SARVAM_DICTATION_API_KEY='voice-test'", voice)
            self.assertNotIn("SARVAM_API_KEY=", voice)
            secret["LOOMY_VAPID_PRIVATE_KEY"] = "test-value"
            fetch.return_value.stdout = json.dumps(secret)
            module.main()
            self.assertIn("LOOMY_VAPID_PRIVATE_KEY='test-value'", write.call_args.args[1])

    def test_private_atomic_file(self):
        with tempfile.TemporaryDirectory() as parent:
            dest = Path(parent) / "private" / "deploy.env"
            module.write_private(dest, "first\n")
            module.write_private(dest, "second\n")
            self.assertEqual(dest.read_text(), "second\n")
            self.assertEqual(stat.S_IMODE(os.stat(dest).st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(os.stat(dest.parent).st_mode), 0o700)

    def test_configured_mode_switches_providers_and_validates_google_domain(self):
        base = [
            "prepare-env", "--secret-arn", "secret", "--region", "ap-south-1", "--browser-id", "id",
            "--artifacts-bucket", "files", "--rivet-bucket", "rivet", "--log-group", "logs",
            "--public-origin", "https://loomy.example.com",
            "--cognito-user-pool-id", "ap-south-1_abc", "--cognito-client-id", "client123",
            "--cognito-domain", "loomy.auth.ap-south-1.amazoncognito.com",
            "--google-auth-enabled", "true", "--users-table", "loomy-pilot-users",
        ]
        secret = {
            "RIVET_TOKEN": "rivet-test",
            "SARVAM_API_KEY": "sarvam-test",
            "COMPOSIO_API_KEY": "composio-test",
            "TAVILY_API_KEY": "tavily-test",
        }
        with patch("sys.argv", base), patch.object(module.subprocess, "run") as fetch, patch.object(module, "write_private") as write:
            fetch.return_value.stdout = json.dumps(secret)
            module.main()
            rendered = write.call_args.args[1]
            self.assertIn("LOOMY_MODEL_PROVIDER='sarvam'", rendered)
            self.assertIn("LOOMY_TOOL_PROVIDER='composio'", rendered)
            self.assertIn("LOOMY_GOOGLE_AUTH_ENABLED='true'", rendered)
            self.assertIn("TAVILY_API_KEY='tavily-test'", rendered)

        no_domain = [item for item in base if item not in ("--cognito-domain", "loomy.auth.ap-south-1.amazoncognito.com")]
        with patch("sys.argv", no_domain), patch.object(module.subprocess, "run") as fetch:
            fetch.return_value.stdout = json.dumps({"RIVET_TOKEN": "rivet-test"})
            with self.assertRaises(SystemExit):
                module.main()


if __name__ == "__main__":
    unittest.main()

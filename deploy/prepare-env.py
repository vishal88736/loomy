#!/usr/bin/env python3
"""Render the exact production Compose environment from Secrets Manager.

This file is written to a private runtime directory, never stdout or the checkout.
"""
import argparse
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile

REQUIRED_SECRET_KEYS = ("RIVET_TOKEN",)
OPTIONAL_SECRET_KEYS = (
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    "SARVAM_API_KEY",
    "GOOGLE_OAUTH_CLIENT_ID",
    "GOOGLE_OAUTH_CLIENT_SECRET",
    "GOOGLE_OAUTH_TOKEN_KEY",
    "SARVAM_DICTATION_API_KEY",
    "COMPOSIO_API_KEY",
    "TAVILY_API_KEY",
    "LOOMY_VAPID_PRIVATE_KEY",
)


def dotenv(values: dict[str, str]) -> str:
    """Compose single-quoted values are literal (including $, #, and spaces)."""
    lines = []
    for key, value in values.items():
        # The secret fields here are URLs and tokens, not arbitrary multiline text.
        if not isinstance(value, str) or not value.strip() or any(
            ord(char) < 32 or char in "'\\" for char in value
        ):
            raise ValueError(f"Missing or unsupported value for {key}")
        lines.append(f"{key}='{value}'\n")
    return "".join(lines)


def write_private(path: Path, contents: str) -> None:
    """Replace the configuration atomically without leaving a world-readable file."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    with tempfile.NamedTemporaryFile(
        dir=path.parent, mode="w", encoding="utf-8", delete=False
    ) as temp:
        try:
            os.fchmod(temp.fileno(), 0o600)
            temp.write(contents)
            temp.flush()
            os.fsync(temp.fileno())
            os.replace(temp.name, path)
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--secret-arn", required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--browser-id", required=True)
    parser.add_argument("--artifacts-bucket", required=True)
    parser.add_argument("--rivet-bucket", required=True)
    parser.add_argument("--log-group", required=True)
    parser.add_argument("--public-origin", required=True)
    parser.add_argument("--cognito-user-pool-id", default="")
    parser.add_argument("--cognito-client-id", default="")
    parser.add_argument("--cognito-domain", default="")
    parser.add_argument("--google-auth-enabled", default="false")
    parser.add_argument("--users-table", default="")
    parser.add_argument("--bedrock-model", default="apac.amazon.nova-lite-v1:0")
    parser.add_argument("--default-free-tokens", default="25000")
    args = parser.parse_args()
    try:
        result = subprocess.run(
            ["aws", "secretsmanager", "get-secret-value", "--secret-id", args.secret_arn,
             "--region", args.region, "--query", "SecretString", "--output", "text"],
            check=True, capture_output=True, text=True,
        )
        secret = json.loads(result.stdout)
        if not isinstance(secret, dict):
            raise ValueError("Deployment secret must be a JSON object")
        values = {key: secret.get(key) for key in REQUIRED_SECRET_KEYS}
        for key in OPTIONAL_SECRET_KEYS:
            if secret.get(key):
                values[key] = secret[key]
        password_account = secret.get("LOOMY_PASSWORD_TEST_ACCOUNT")
        if password_account is not None:
            if not isinstance(password_account, str) or not re.fullmatch(r"[0-9a-f]{64}:[0-9a-f]{64}", password_account):
                raise ValueError("Invalid LOOMY_PASSWORD_TEST_ACCOUNT")
            values["LOOMY_PASSWORD_TEST_ACCOUNT"] = password_account
        auth_mode = "cognito" if (args.cognito_user_pool_id and args.cognito_client_id) else "oauth"
        model_provider = "bedrock" if not secret.get("SARVAM_API_KEY") else "sarvam"
        tool_provider = "composio" if secret.get("COMPOSIO_API_KEY") else "none"
        values.update({
            "AWS_REGION": args.region,
            "LOOMY_PUBLIC_ORIGIN": args.public_origin,
            "LOOMY_AUTH_MODE": auth_mode,
            "LOOMY_MODEL_PROVIDER": model_provider,
            "LOOMY_BEDROCK_MODEL": args.bedrock_model,
            "LOOMY_DEFAULT_FREE_TOKENS": args.default_free_tokens,
            "LOOMY_WEEKLY_TOKEN_LIMIT": args.default_free_tokens,
            "LOOMY_TOOL_PROVIDER": tool_provider,
            "LOOMY_AGENTCORE_BROWSER_IDENTIFIER": args.browser_id,
            "LOOMY_ARTIFACTS_BUCKET": args.artifacts_bucket,
            "RIVET_BUCKET": args.rivet_bucket,
            "LOOMY_LOG_GROUP": args.log_group,
            "LOOMY_STATE_DIR": "/srv/loomy/state",
        })
        if auth_mode == "cognito":
            values["LOOMY_COGNITO_USER_POOL_ID"] = args.cognito_user_pool_id
            values["LOOMY_COGNITO_CLIENT_ID"] = args.cognito_client_id
            google_enabled = args.google_auth_enabled == "true"
            if google_enabled and not args.cognito_domain:
                raise ValueError("--cognito-domain is required when Google auth is enabled")
            values["LOOMY_GOOGLE_AUTH_ENABLED"] = "true" if google_enabled else "false"
            if args.cognito_domain:
                values["LOOMY_COGNITO_DOMAIN"] = args.cognito_domain
        if args.users_table:
            values["LOOMY_USERS_TABLE"] = args.users_table
        write_private(Path("/run/loomy/deploy.env"), dotenv(values))
    except (subprocess.CalledProcessError, OSError, json.JSONDecodeError):
        raise SystemExit("Could not securely read or write deployment configuration") from None
    except ValueError as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()

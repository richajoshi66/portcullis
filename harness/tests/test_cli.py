from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from portcullis_harness import cli


def test_reads_the_key_from_the_environment_or_the_env_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env_file = tmp_path / ".env"
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    with pytest.raises(SystemExit, match="needs GEMINI_API_KEY"):
        cli.api_key(env_file)
    env_file.write_text("GEMINI_API_KEY=from-file\n", "utf-8")
    assert cli.api_key(env_file) == "from-file"
    monkeypatch.setenv("GEMINI_API_KEY", "from-env")
    assert cli.api_key(env_file) == "from-env"


def test_lists_only_models_that_generate_content(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    models = [
        SimpleNamespace(name="models/flash-lite", supported_actions=["generateContent"]),
        SimpleNamespace(name="models/embedder", supported_actions=["embedContent"]),
    ]

    class Listing:
        def list(self) -> list[Any]:
            return models

    monkeypatch.setattr(cli, "live_models", lambda _env_file: Listing())
    assert cli.main(["models"]) == 0
    assert capsys.readouterr().out == "models/flash-lite\n"


def test_the_policy_digest_names_the_exact_policy() -> None:
    source = cli.DEFAULT_POLICY.read_text("utf-8")
    assert cli.policy_digest(source) == cli.policy_digest(source)
    assert cli.policy_digest(source) != cli.policy_digest(source + " ")
    assert len(cli.policy_digest(source)) == 16

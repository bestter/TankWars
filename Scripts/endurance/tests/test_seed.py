import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock

from run import Driver, ROOT, arguments


class SeedTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = json.loads((ROOT / "Scripts/endurance/config.example.json").read_text(encoding="utf-8"))

    def parse(self, *extra, output="out"):
        path = self.root / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        return arguments(["--url", "http://localhost:4173", "--output", str(self.root / output),
                          "--expected-build", "build-id", "--config", str(path), "--duration-ms", "1000",
                          "--safety-seconds", "200", *extra])

    def test_optional_config_and_cli_override(self):
        self.assertIsNone(self.parse().config_data.get("seed"))
        self.config["seed"] = None
        self.assertIsNone(self.parse().config_data["seed"])
        for seed in (0, 4106073387, 4294967295):
            with self.subTest(seed=seed):
                self.config["seed"] = seed
                self.assertEqual(self.parse().config_data["seed"], seed)
                self.assertEqual(self.parse("--seed", "0").config_data["seed"], 0)

    def test_invalid_config_and_cli(self):
        for invalid in (False, True, "1", 0.5, -1, 4294967296):
            with self.subTest(config=invalid), self.assertRaises(SystemExit):
                self.config["seed"] = invalid
                self.parse()
        del self.config["seed"]
        for invalid in ("true", "0.5", "-1", "4294967296"):
            with self.subTest(cli=invalid), self.assertRaises(SystemExit):
                self.parse("--seed", invalid)

    async def test_form_and_initial_export(self):
        for index, (requested, reported, valid) in enumerate((
            (None, None, True), (0, 0, True), (4106073387, 4106073387, True),
            (0, None, False), (0, False, False), (4106073387, 12, False), (None, 42, False),
        )):
            with self.subTest(requested=requested, reported=reported):
                self.config["seed"] = requested
                args = self.parse(output=f"run-{index}")
                actual = dict(args.config_data, maxDurationMs=1000, maxBlocks=None)
                actual["players"] = [{"aiProfile": profile} for profile in actual.pop("profiles")]
                if reported is None:
                    del actual["seed"]  # Older exports omit the optional field.
                else:
                    actual["seed"] = reported
                summary = {"schemaVersion": 2, "session": {"id": "session", "build": "build-id", "config": actual}}
                page = Mock(goto=AsyncMock(), wait_for_function=AsyncMock(), evaluate=AsyncMock(return_value=summary))
                page.get_by_role.return_value = AsyncMock()
                page.get_by_label.return_value = AsyncMock()
                field = page.locator.return_value = AsyncMock()
                driver = Driver(args)
                if valid:
                    await driver.configure(page)
                else:
                    with self.assertRaisesRegex(ValueError, "CONFIGURATION_MISMATCH: seed"):
                        await driver.configure(page)
                if requested is None:
                    page.locator.assert_not_called()
                else:
                    page.locator.assert_called_once_with('input[name="seed"]')
                    field.fill.assert_awaited_once_with(str(requested))
                self.assertEqual(json.loads((args.output / "initial.json").read_text(encoding="utf-8")), summary)

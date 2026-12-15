import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import yaml

SCRIPT = Path(__file__).with_name("sync-zen-models")

CPA = """\
api-keys:
  claude:
  - name: opencode-cc
    base-url: http://127.0.0.1:8787
    models:
    - name: deepseek-v4.1-flash-free
      alias: oc/deepseek-v4.1-flash-free
      display-name: DeepSeek V4.1 Flash 1214 Free
      max-context-length: 200000
      max-output-tokens: 32000
    api-key: keep-me
other:
  untouched: true
"""

T3 = {
    "providerInstances": {
        "claudeAgent": {
            "config": {
                "customModels": [
                    {"slug": "oc/deepseek-v4.1-flash-free", "name": "DeepSeek"}
                ]
            }
        }
    }
}

CATALOG = {
    "data": [
        {"id": "deepseek-v4.1-flash-free", "name": "DeepSeek",
         "limit": {"context": 200000, "output": 32000},
         "capabilities": {"reasoning": {"supported": True, "effort": ["low", "high", "max"]}}},
        {"id": "muse-ember-1.1-free", "name": "Muse Ember 1.1 Free",
         "api": {"responses": {"base_url": "https://example/v1"}},
         "limit": {"context": 1048576, "output": 270000},
         "capabilities": {"reasoning": {"supported": True,
                                        "effort": ["low", "medium", "high", "xhigh", "max"]}}},
        {"id": "jev-1.13-free", "name": "Jev",
         "api": {"systemone": {"base_url": "https://example/systemone/v1"}},
         "limit": {"context": 200000, "output": 32000}},
    ]
}


class SyncZenModelsTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="sync-zen-")
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.cpa = root / "config.yaml"
        self.cpa.write_text(CPA)
        self.t3 = root / "settings.json"
        self.t3.write_text(json.dumps(T3))
        self.catalog = root / "catalog.json"
        self.catalog.write_text(json.dumps(CATALOG))
        self.environment = dict(
            os.environ,
            OPENCODE_CC_CPA_CONFIG=str(self.cpa),
            OPENCODE_CC_T3_SETTINGS=str(self.t3),
        )

    def run_script(self, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--catalog", f"file://{self.catalog}", *args],
            capture_output=True, text=True, env=self.environment, check=True,
        )

    def cpa_models(self):
        data = yaml.safe_load(self.cpa.read_text())
        provider = data["api-keys"]["claude"][0]
        return provider, {m["alias"] for m in provider["models"]}

    def test_dry_run_changes_nothing(self):
        result = self.run_script()
        self.assertIn("oc/muse-ember-1.1-free", result.stdout)
        self.assertEqual(self.cpa.read_text(), CPA)
        self.assertEqual(json.loads(self.t3.read_text()), T3)

    def test_apply_adds_only_supported_models(self):
        result = self.run_script("--apply", "--t3")
        self.assertIn("systemone", result.stdout)
        provider, aliases = self.cpa_models()
        self.assertEqual(aliases, {"oc/deepseek-v4.1-flash-free",
                                   "oc/muse-ember-1.1-free"})
        self.assertEqual(provider["api-key"], "keep-me")
        muse = [m for m in provider["models"] if m["alias"] == "oc/muse-ember-1.1-free"][0]
        self.assertEqual(muse["max-context-length"], 1048576)
        self.assertEqual(muse["thinking"]["levels"], ["low", "medium", "high", "xhigh", "max"])
        custom = json.loads(self.t3.read_text())["providerInstances"]["claudeAgent"]["config"]["customModels"]
        self.assertEqual({c["slug"] for c in custom},
                         {"oc/deepseek-v4.1-flash-free", "oc/muse-ember-1.1-free"})
        self.assertTrue(list(Path(self.directory.name).glob("config.yaml.bak-sync-*")))

    def test_apply_is_idempotent(self):
        self.run_script("--apply", "--t3")
        first = self.cpa.read_text()
        self.run_script("--apply", "--t3")
        self.assertEqual(self.cpa.read_text(), first)


if __name__ == "__main__":
    unittest.main()

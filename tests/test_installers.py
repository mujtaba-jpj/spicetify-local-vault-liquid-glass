"""Cross-platform installer, service template, and manifest validation tests (PR 4)."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestCrossPlatformInstallers(unittest.TestCase):
    def test_manifest_json_valid_and_cross_platform(self) -> None:
        manifest_path = REPO_ROOT / "manifest.json"
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertIsInstance(data, list)
        self.assertEqual(len(data), 2)
        names = {item["name"] for item in data}
        self.assertIn("Apple Music Liquid Glass Pro", names)
        self.assertIn("Local Vault", names)
        for item in data:
            tags = set(item.get("tags") or [])
            for expected in ("macos", "windows", "linux"):
                self.assertIn(expected, tags, f"{item['name']} missing tag {expected!r}")

    def test_service_templates_valid(self) -> None:
        systemd_tpl = REPO_ROOT / "local-vault-companion" / "spicetify-local-vault.service.template"
        self.assertTrue(systemd_tpl.is_file())
        content = systemd_tpl.read_text(encoding="utf-8")
        self.assertIn("[Unit]", content)
        self.assertIn("[Service]", content)
        self.assertIn("[Install]", content)
        self.assertIn('ExecStart=/usr/bin/env bash "__RUN_SCRIPT__"', content)
        self.assertIn("WantedBy=default.target", content)

    def test_gitattributes_enforces_shell_lf(self) -> None:
        ga = (REPO_ROOT / ".gitattributes").read_text(encoding="utf-8")
        self.assertIn("*.sh text eol=lf", ga)
        self.assertIn("*.ps1 text eol=crlf", ga)

    def test_unix_scripts_structure_and_bash_syntax(self) -> None:
        install_sh = (REPO_ROOT / "install.sh").read_text(encoding="utf-8")
        revert_sh = (REPO_ROOT / "revert.sh").read_text(encoding="utf-8")
        run_sh = (REPO_ROOT / "local-vault-companion" / "run.sh").read_text(encoding="utf-8")

        # install.sh invariants
        self.assertIn('"$SPICETIFY_BIN" -c', install_sh)
        self.assertIn('"$OS_NAME" == "Darwin"', install_sh)
        self.assertIn('"$OS_NAME" == "Linux"', install_sh)
        self.assertIn("spicetify-local-vault.service.template", install_sh)
        self.assertIn("--vault-only", install_sh)
        self.assertIn("--theme-only", install_sh)
        self.assertIn("sleep 0.6", install_sh)
        self.assertIn("Artist Hero Gradient", install_sh)
        self.assertNotIn("Ambient Album Aura", install_sh)

        # revert.sh invariants
        self.assertIn('"$SPICETIFY_BIN" -c', revert_sh)
        self.assertIn("AppleMusicLiquidGlassPro", revert_sh)
        self.assertIn('config current_theme ""', revert_sh)
        self.assertIn("spicetify-local-vault.service", revert_sh)

        # run.sh expanded PATH
        self.assertIn("${HOME}/.local/bin", run_sh)
        self.assertIn("/home/linuxbrew/.linuxbrew/bin", run_sh)
        self.assertIn("/snap/bin", run_sh)

        bash_bin = shutil.which("bash")
        if not bash_bin and sys.platform == "win32":
            git_bin = shutil.which("git")
            if git_bin:
                git_root = Path(git_bin).resolve().parent.parent
                for rel_bash in ("bin/bash.exe", "usr/bin/bash.exe"):
                    cand = git_root / rel_bash
                    if cand.is_file():
                        bash_bin = str(cand)
                        break
        if bash_bin:
            for script in ("install.sh", "revert.sh", "local-vault-companion/run.sh"):
                proc = subprocess.run(
                    [bash_bin, "-n", str(REPO_ROOT / script)],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, f"bash -n failed on {script}: {proc.stderr}")

    @unittest.skipUnless(sys.platform == "win32", "PowerShell 5.1 AST parser check runs on Windows")
    def test_powershell_scripts_parse_cleanly(self) -> None:
        ps_bin = shutil.which("powershell") or shutil.which("powershell.exe")
        self.assertIsNotNone(ps_bin, "Windows PowerShell should be available on win32")
        for script_name in ("install.ps1", "revert.ps1"):
            script_path = REPO_ROOT / script_name
            self.assertTrue(script_path.is_file(), f"Missing {script_name}")
            ps_cmd = (
                "$errors = $null; $tokens = $null; "
                f"[void][System.Management.Automation.Language.Parser]::ParseFile('{script_path}', [ref]$tokens, [ref]$errors); "
                "if ($errors -and $errors.Count -gt 0) { "
                "$errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }"
            )
            proc = subprocess.run(
                [ps_bin, "-NoProfile", "-Command", ps_cmd],
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc.returncode, 0, f"PowerShell parse errors in {script_name}: {proc.stderr}")

        # Verify key features in install.ps1 and revert.ps1
        install_ps1 = (REPO_ROOT / "install.ps1").read_text(encoding="utf-8")
        revert_ps1 = (REPO_ROOT / "revert.ps1").read_text(encoding="utf-8")
        for flag in ("$VaultOnly", "$ThemeOnly", "$NoTheme", "$Link", "$NoAgent", "--vault-only", "--theme-only"):
            self.assertIn(flag, install_ps1)
        self.assertIn("New-Item -ItemType Junction", install_ps1)
        self.assertIn("Register-ScheduledTask", install_ps1)
        self.assertIn("pythonw.exe", install_ps1)
        self.assertIn("-Encoding Unicode", install_ps1)
        self.assertIn("backup apply", install_ps1)
        self.assertIn("local-vault-companion*server.py*", revert_ps1)
        self.assertIn("AppleMusicLiquidGlassPro", revert_ps1)
        self.assertIn("PSVersionTable.PSVersion", revert_ps1)
        self.assertIn("current_theme $emptyVal color_scheme $emptyVal", revert_ps1)


if __name__ == "__main__":
    unittest.main(verbosity=2)

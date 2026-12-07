#!/usr/bin/env python3
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TRACKED = subprocess.run(
    ["git", "ls-files", "-z"],
    cwd=ROOT,
    check=True,
    capture_output=True,
).stdout.split(b"\0")


class HostToolsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="sb4ksu-tools-")
        self.root = Path(self.temp.name)
        self.repo = self.root / "repo"
        for raw in TRACKED:
            if not raw:
                continue
            rel = raw.decode()
            target = self.repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / rel, target)
        self.git("init", "-q")
        self.git("add", "-A")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True)

    def run_command(self, args, cwd=None, env=None):
        return subprocess.run(
            args,
            cwd=cwd or self.repo,
            env=env,
            text=True,
            capture_output=True,
            timeout=30,
        )

    def build(self):
        result = self.run_command(["bash", "module/build.sh"])
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        return result

    def test_build_reports_manifest_failure_and_keeps_the_archive(self):
        archive = self.repo / "module/dist/sb4ksu-0.1.0.zip"
        archive.parent.mkdir()
        archive.write_bytes(b"previous")
        manifest = self.repo / "tools/module-files.json"
        manifest.write_text(manifest.read_text().replace('"install-only"', '"installonly"'))
        real_python = shutil.which("python3")
        shim = self.root / "bin/python3"
        shim.parent.mkdir()
        shim.write_text(
            "#!/bin/sh\n"
            "for arg do\n"
            "  case \"$arg\" in\n"
            "    */manifest.py) exit 1 ;;\n"
            "  esac\n"
            "done\n"
            f"exec {shlex.quote(real_python)} \"$@\"\n"
        )
        shim.chmod(0o755)
        env = os.environ.copy()
        env["PATH"] = f"{shim.parent}:{env['PATH']}"

        result = self.run_command(["bash", "module/build.sh"], env=env)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertNotIn("安装包:", result.stdout)
        self.assertIn("读取模块清单失败", result.stderr)
        self.assertEqual(archive.read_bytes(), b"previous")

    def test_build_prints_an_archive_the_caller_can_open(self):
        result = self.build()
        line = next(
            line for line in result.stdout.splitlines() if line.startswith("安装包: ")
        )
        path = Path(line.removeprefix("安装包: ").rsplit(" (", 1)[0])
        self.assertTrue(path.is_file(), path)

    def test_deploy_resolves_the_zip_from_the_callers_directory(self):
        self.build()
        zips = self.root / "zips"
        zips.mkdir()
        shutil.copy2(self.repo / "module/dist/sb4ksu-0.1.0.zip", zips / "good.zip")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        adb = bin_dir / "adb"
        adb.write_text(
            "#!/bin/sh\n"
            "case \"$1\" in\n"
            "  devices) printf 'List of devices attached\\nFAKE123\\tdevice\\n' ;;\n"
            "  shell|push) ;;\n"
            "  *) exit 1 ;;\n"
            "esac\n"
        )
        adb.chmod(0o755)
        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env['PATH']}"

        result = self.run_command(
            ["bash", str(self.repo / "tools/deploy.sh"), "--dry-run", "--zip", "good.zip"],
            cwd=zips,
            env=env,
        )

        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("dry-run", result.stdout)

    def test_check_reports_a_manifest_file_missing_from_the_tree(self):
        (self.repo / "module/webroot/logs.js").unlink()

        result = self.run_command([sys.executable, "tools/check.py"])

        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        self.assertIn("manifest file missing from tree: webroot/logs.js", result.stdout)

    def test_check_reports_a_tree_without_git(self):
        shutil.rmtree(self.repo / ".git")

        result = self.run_command([sys.executable, "tools/check.py"])

        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        self.assertIn("repository tree is unavailable", result.stdout)


if __name__ == "__main__":
    unittest.main()

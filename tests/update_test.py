#!/usr/bin/env python3
"""更新流程的行为测试：检查、替换、失败、回滚，都从 update.sh 的公开命令观察。"""
import io
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tarfile
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
UPDATE = ROOT / "module" / "update.sh"
CTL = ROOT / "module" / "ctl.sh"
STATUS = re.compile(r"state=running pid=([0-9]+) uptime=")
TERMINAL = {
    "update-available",
    "up-to-date",
    "check-failed",
    "updated",
    "download-failed",
    "update-failed",
    "rolled-back",
    "rollback-failed",
}

FAKE_CORE = '''#!/usr/bin/env python3
import json, signal, sys, time
VERSION = "{version}"
MODE = "{mode}"
if sys.argv[1] == "version":
    print("sing-box version " + VERSION)
    raise SystemExit(0)
json.load(open(sys.argv[sys.argv.index("-c") + 1]))
if sys.argv[1] == "check":
    print("INFO fake check", flush=True)
    if MODE == "bad-check":
        print("fake core: invalid configuration marker", file=sys.stderr)
        raise SystemExit(1)
    raise SystemExit(0)
if "run" in sys.argv:
    if MODE == "bad-run":
        print("fake core: early run failure", file=sys.stderr, flush=True)
        raise SystemExit(7)
    print("INFO sing-box started (fake)", flush=True)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    while True:
        time.sleep(1)
'''

FAKE_WGET = r'''#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_WGET_CALLS"
out= url= prev=
for arg in "$@"; do
    [ "$prev" != -O ] || out=$arg
    case $arg in https://*) url=$arg ;; esac
    prev=$arg
done
[ -z "${FAKE_WGET_DELAY:-}" ] || sleep "$FAKE_WGET_DELAY"
case $url in
    */releases/latest)
        printf '  HTTP/1.1 302 Found\n' >&2
        [ ! -f "$FAKE_WGET_HEADERS" ] || cat "$FAKE_WGET_HEADERS" >&2
        [ -z "$FAKE_WGET_LOCATION" ] || printf '  Location: %s\n' "$FAKE_WGET_LOCATION" >&2
        exit "${FAKE_WGET_LATEST_CODE:-0}"
        ;;
    */releases/download/*)
        if [ "${FAKE_WGET_DOWNLOAD_CODE:-0}" != 0 ]; then
            printf 'wget: server returned error: HTTP/1.1 404 Not Found\n' >&2
            exit "$FAKE_WGET_DOWNLOAD_CODE"
        fi
        cp "$FAKE_WGET_PACKAGE" "$out"
        exit 0
        ;;
esac
printf 'wget: unexpected url %s\n' "$url" >&2
exit 1
'''

ROUTE_FAKE = r'''#!/bin/sh
iface=$(cat "$SING_BOX_ROUTE_STATE" 2>/dev/null)
case $* in
    rule)
        [ -z "$iface" ] || printf '31000:\tfrom all fwmark 0x0/0xffff iif lo lookup 1023\n'
        ;;
    "route show table 1023 default")
        [ -z "$iface" ] || printf 'default via 192.168.1.1 dev %s proto dhcp\n' "$iface"
        ;;
    *) exit 1 ;;
    esac
exit 0
'''


class UpdateTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="sb4ksu-update-")
        self.data = Path(self.temp.name) / "data"
        self.run_dir = self.data / "run"
        self.bin_dir = self.data / "bin"
        self.bin_dir.mkdir(parents=True)
        self.run_dir.mkdir()
        self.core = self.bin_dir / "sing-box"
        self.backup = self.bin_dir / "sing-box.bak"
        self.config = self.data / "config.json"
        self.config.write_text(json.dumps({"log": {"level": "info"}}))
        self.tools = Path(self.temp.name) / "tools"
        self.tools.mkdir()
        self.busybox = self.tools / "busybox"
        self.busybox.write_text('#!/bin/sh\nshift 3\nexec sh "$@"\n')
        self.busybox.chmod(0o755)
        self.wget_log = Path(self.temp.name) / "wget-calls"
        self.headers = Path(self.temp.name) / "headers"
        self.package = Path(self.temp.name) / "pkg.tar.gz"
        self.env = os.environ.copy()
        self.env.update(
            SING_BOX_DATA=str(self.data),
            SING_BOX_STARTUP_LOG=str(self.run_dir / "startup.log"),
            SING_BOX_BUSYBOX=str(self.busybox),
            SING_BOX_TICK="0.1",
            SING_BOX_WATCHDOG="0",
            FAKE_WGET_CALLS=str(self.wget_log),
            FAKE_WGET_HEADERS=str(self.headers),
            FAKE_WGET_PACKAGE=str(self.package),
            FAKE_WGET_LOCATION="",
            PATH=f"{self.tools}:{os.environ['PATH']}",
        )
        wget = self.tools / "wget"
        wget.write_text(FAKE_WGET)
        wget.chmod(0o755)
        self.install_core("1.14.7")
        self.make_package("1.14.8")

    def tearDown(self):
        for pid in self.fake_pids() + self.watchdog_pids():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.temp.cleanup()

    @staticmethod
    def live_processes():
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                argv = (entry / "cmdline").read_bytes().split(b"\0")
                stat = (entry / "stat").read_text().rpartition(") ")[2]
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
            if stat.startswith("Z"):
                continue
            yield int(entry.name), argv

    def fake_pids(self):
        needle = str(self.core).encode()
        return [
            pid
            for pid, argv in self.live_processes()
            if needle in argv and b"run" in argv
        ]

    def watchdog_pids(self):
        needle = str(ROOT / "module" / "sing-box" / "watchdog.sh").encode()
        return [pid for pid, argv in self.live_processes() if needle in argv]

    def install_core(self, version, mode="ok"):
        self.core.write_text(FAKE_CORE.format(version=version, mode=mode))
        self.core.chmod(0o755)

    def make_package(self, version, mode="ok", payload=None):
        body = (
            FAKE_CORE.format(version=version, mode=mode).encode()
            if payload is None
            else payload
        )
        with tarfile.open(self.package, "w:gz") as archive:
            info = tarfile.TarInfo(f"sing-box-{version}-android-arm64/sing-box")
            info.size = len(body)
            info.mode = 0o755
            archive.addfile(info, io.BytesIO(body))

    def latest(self, tag):
        self.env["FAKE_WGET_LOCATION"] = (
            f"https://github.com/SagerNet/sing-box/releases/tag/{tag}" if tag else ""
        )

    def cli(self, command, *extra, timeout=30):
        return subprocess.run(
            ["sh", str(UPDATE), command, *extra],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=timeout,
        )

    def ctl(self, command, timeout=30):
        return subprocess.run(
            ["sh", str(CTL), command],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=timeout,
        )

    def record(self, timeout=30):
        result = self.cli("state", timeout=timeout)
        self.assertEqual(result.returncode, 0, result.stderr)
        fields = {}
        for line in result.stdout.splitlines():
            key, _, value = line.partition("=")
            fields[key] = value
        return fields

    def settle(self, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            fields = self.record()
            if fields.get("state") in TERMINAL:
                return fields
            time.sleep(0.05)
        self.fail(f"更新任务没有落到终态：{self.record()}")

    def run_job(self, command, timeout=30):
        launched = self.cli(command, timeout=timeout)
        self.assertEqual(launched.returncode, 0, launched.stdout + launched.stderr)
        return self.settle(timeout=timeout)

    def check(self, tag="v1.14.8", timeout=30):
        self.latest(tag)
        return self.run_job("check", timeout=timeout)

    def start_core(self):
        started = self.ctl("start")
        self.assertEqual(started.returncode, 0, started.stdout + started.stderr)
        match = STATUS.match(started.stdout)
        self.assertIsNotNone(match, started.stdout)
        return int(match.group(1))

    def running_pid(self):
        match = STATUS.match(self.ctl("status").stdout)
        return int(match.group(1)) if match else None

    def wget_calls(self):
        return self.wget_log.read_text().splitlines() if self.wget_log.exists() else []

    def install_route_fakes(self):
        self.route_state = Path(self.temp.name) / "route-state"
        self.route_state.write_text("wlan0\n")
        self.env["SING_BOX_ROUTE_STATE"] = str(self.route_state)
        self.env["SING_BOX_WATCHDOG"] = "1"
        self.env["SING_BOX_WATCHDOG_TICK"] = "0.05"
        for name, body in (("ip", ROUTE_FAKE), ("iptables", "#!/bin/sh\nexit 0\n")):
            tool = self.tools / name
            tool.write_text(body)
            tool.chmod(0o755)

    def test_version_reads_the_installed_binary(self):
        self.assertEqual(self.cli("version").stdout, "version=1.14.7\n")
        self.install_core("2.0.0")
        self.assertEqual(self.cli("version").stdout, "version=2.0.0\n")

    def test_version_is_empty_without_a_core(self):
        self.core.unlink()
        result = self.cli("version")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "version=\n")

    def test_state_starts_idle(self):
        self.assertEqual(self.record(), {"state": "idle"})

    def test_check_uses_the_release_redirect_and_a_timeout(self):
        self.assertEqual(self.check()["state"], "update-available")
        call = self.wget_calls()[0]
        self.assertIn("https://github.com/SagerNet/sing-box/releases/latest", call)
        self.assertNotIn("api.github.com", call)
        self.assertIn("-S", call)
        self.assertRegex(call, r"-T \d+")

    def test_check_reports_the_new_version(self):
        fields = self.check()
        self.assertEqual(fields, {"state": "update-available", "target": "1.14.8"})

    def test_check_reports_up_to_date_for_the_same_version(self):
        self.assertEqual(self.check(tag="v1.14.7"), {"state": "up-to-date"})

    def test_check_reports_up_to_date_when_installed_is_newer(self):
        self.assertEqual(self.check(tag="v1.0.0"), {"state": "up-to-date"})

    def test_check_compares_versions_numerically(self):
        self.install_core("1.9.0")
        self.assertEqual(self.check(tag="v1.10.0")["state"], "update-available")

    def test_check_without_a_redirect_fails(self):
        self.env["FAKE_WGET_LATEST_CODE"] = "1"
        fields = self.check(tag="")
        self.assertEqual(fields["state"], "check-failed")
        self.assertIn("302", fields["error"])

    def test_check_fails_on_a_forbidden_response(self):
        self.headers.write_text("  HTTP/1.1 403 Forbidden\nrate limit exceeded\n")
        self.env["FAKE_WGET_LATEST_CODE"] = "1"
        fields = self.check(tag="")
        self.assertEqual(fields["state"], "check-failed")
        self.assertIn("rate limit exceeded", fields["error"])

    def test_check_rejects_a_non_release_tag(self):
        self.assertEqual(self.check(tag="v1.15.0-beta.1")["state"], "check-failed")

    def test_check_rejects_a_malformed_version(self):
        for tag in ("v1..0", "v.1.0", "v1.0.", "v"):
            with self.subTest(tag=tag):
                self.assertEqual(self.check(tag=tag)["state"], "check-failed")

    def test_a_huge_single_header_line_stays_bounded(self):
        # 回归锁：设备上的正则引擎在几百 KB 的单行上会永转。解析必须先截短再匹配。
        self.headers.write_text("X-Big: " + "a" * 300_000 + "\n")
        started = time.monotonic()
        fields = self.check(timeout=20)
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(fields["state"], "update-available")

    def test_a_huge_location_line_stays_bounded(self):
        self.headers.write_text("Location: https://x/" + "a" * 300_000 + "\n")
        self.env["FAKE_WGET_LOCATION"] = ""
        started = time.monotonic()
        fields = self.check(timeout=20)
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(fields["state"], "check-failed")

    def test_apply_restarts_a_running_core_and_drops_the_backup(self):
        old = self.start_core()
        self.check()
        self.assertEqual(self.run_job("apply")["state"], "updated")
        self.assertEqual(self.cli("version").stdout, "version=1.14.8\n")
        new = self.running_pid()
        self.assertIsNotNone(new)
        self.assertNotEqual(new, old)
        self.assertFalse(self.backup.exists(), "启动成功后备份应当被删")

    def test_apply_keeps_a_stopped_core_stopped_and_keeps_the_backup(self):
        self.check()
        self.assertEqual(self.run_job("apply")["state"], "updated")
        self.assertIsNone(self.running_pid())
        self.assertEqual(self.fake_pids(), [])
        self.assertTrue(self.backup.exists(), "停核更新必须留着备份")
        self.assertEqual(self.cli("version").stdout, "version=1.14.8\n")
        self.start_core()
        self.assertFalse(self.backup.exists(), "下次真正启动成功后备份应当被删")

    def test_a_failed_download_never_touches_the_core(self):
        before = self.core.read_bytes()
        pid = self.start_core()
        self.check()
        self.env["FAKE_WGET_DOWNLOAD_CODE"] = "1"
        fields = self.run_job("apply")
        self.assertEqual(fields["state"], "download-failed")
        self.assertIn("404", fields["error"])
        self.assertEqual(self.core.read_bytes(), before)
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.running_pid(), pid)

    def test_an_unrunnable_package_is_a_download_failure(self):
        before = self.core.read_bytes()
        self.make_package("1.14.8", payload=b"not an executable\n")
        self.check()
        fields = self.run_job("apply")
        self.assertEqual(fields["state"], "download-failed")
        self.assertEqual(self.core.read_bytes(), before)
        self.assertFalse(self.backup.exists())

    def test_a_package_of_another_version_is_a_download_failure(self):
        before = self.core.read_bytes()
        self.check()
        self.make_package("9.9.9")
        fields = self.run_job("apply")
        self.assertEqual(fields["state"], "download-failed")
        self.assertIn("9.9.9", fields["error"])
        self.assertEqual(self.core.read_bytes(), before)
        self.assertFalse(self.backup.exists())

    def test_a_failed_update_keeps_the_new_core_and_the_backup(self):
        old_bytes = self.core.read_bytes()
        self.start_core()
        self.check()
        self.make_package("1.14.8", mode="bad-check")
        fields = self.run_job("apply")
        self.assertEqual(fields["state"], "update-failed")
        self.assertIn("config-invalid", fields["error"])
        self.assertEqual(self.cli("version").stdout, "version=1.14.8\n")
        self.assertEqual(self.backup.read_bytes(), old_bytes)
        self.assertIsNone(self.running_pid(), "更新失败不自动回滚也不自动重启")

    def test_a_failed_update_while_stopped_keeps_the_backup(self):
        self.check()
        self.make_package("1.14.8", mode="bad-check")
        fields = self.run_job("apply")
        self.assertEqual(fields["state"], "update-failed")
        self.assertTrue(self.backup.exists())
        self.assertIsNone(self.running_pid())

    def test_rollback_restores_and_restarts_a_previously_running_core(self):
        old_bytes = self.core.read_bytes()
        self.start_core()
        self.check()
        self.make_package("1.14.8", mode="bad-check")
        self.assertEqual(self.run_job("apply")["state"], "update-failed")
        fields = self.run_job("rollback")
        self.assertEqual(fields, {"state": "rolled-back", "version": "1.14.7"})
        self.assertEqual(self.core.read_bytes(), old_bytes)
        self.assertIsNotNone(self.running_pid())

    def test_rollback_keeps_a_previously_stopped_core_stopped(self):
        self.check()
        self.make_package("1.14.8", mode="bad-check")
        self.assertEqual(self.run_job("apply")["state"], "update-failed")
        self.assertEqual(self.run_job("rollback")["state"], "rolled-back")
        self.assertIsNone(self.running_pid())
        self.assertEqual(self.fake_pids(), [])
        self.assertEqual(self.cli("version").stdout, "version=1.14.7\n")

    def test_a_failed_rollback_reports_its_cause(self):
        self.start_core()
        self.check()
        self.make_package("1.14.8", mode="bad-check")
        self.assertEqual(self.run_job("apply")["state"], "update-failed")
        self.config.unlink()
        fields = self.run_job("rollback")
        self.assertEqual(fields["state"], "rollback-failed")
        self.assertIn("config-missing", fields["error"])
        self.assertEqual(self.cli("version").stdout, "version=1.14.7\n")

    def test_rollback_without_a_backup_fails(self):
        self.check()
        self.assertFalse(self.backup.exists())
        fields = self.run_job("rollback")
        self.assertEqual(fields["state"], "rollback-failed")
        self.assertIn("backup-missing", fields["error"])

    def test_apply_needs_a_check_first(self):
        result = self.cli("apply")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no-update", result.stdout)

    def test_a_second_job_is_rejected_while_one_runs(self):
        self.latest("v1.14.8")
        self.env["FAKE_WGET_DELAY"] = "3"
        self.assertEqual(self.cli("check").returncode, 0)
        busy = self.cli("check")
        self.assertNotEqual(busy.returncode, 0)
        self.assertIn("busy", busy.stdout)
        self.assertEqual(self.settle()["state"], "update-available")

    def test_the_lock_is_free_after_the_job_finishes(self):
        self.check()
        self.assertEqual(self.cli("apply").returncode, 0)
        self.assertEqual(self.settle()["state"], "updated")
        self.latest("v1.14.9")
        self.assertEqual(self.run_job("check")["target"], "1.14.9")

    def test_a_failed_update_leaves_the_watchdog_respecting_the_stop(self):
        self.install_route_fakes()
        self.start_core()
        self.check()
        self.make_package("1.14.8", mode="bad-check")
        self.assertEqual(self.run_job("apply")["state"], "update-failed")
        time.sleep(1.5)
        self.assertIsNone(self.running_pid(), "监视器不该复活一个更新失败的核心")
        self.assertEqual(self.fake_pids(), [])

    def test_rollback_reports_a_core_it_cannot_stop(self):
        import fcntl

        self.check()
        self.make_package("1.14.8", mode="bad-check")
        self.assertEqual(self.run_job("apply")["state"], "update-failed")
        with open(self.run_dir / "control.lock", "a") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                fields = self.run_job("rollback")
            finally:
                fcntl.flock(held, fcntl.LOCK_UN)
        self.assertEqual(fields["state"], "rollback-failed")
        self.assertIn("busy", fields["error"])

    def test_cli_rejects_invalid_arguments(self):
        for args in ((), ("unknown",), ("check", "extra")):
            result = subprocess.run(
                ["sh", str(UPDATE), *args],
                env=self.env,
                text=True,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(result.returncode, 2, args)
            self.assertIn("usage:", result.stderr)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
CTL = ROOT / "module" / "ctl.sh"
ROOT_SERVICE = ROOT / "module" / "service.sh"
STATUS = re.compile(r"state=running pid=([0-9]+) uptime=((?:[0-9]+-)?[0-9]{2}:[0-9]{2}:[0-9]{2})")
WATCHDOG = ROOT / "module" / "sing-box" / "watchdog.sh"


def uptime_seconds(token):
    days, _, clock = token.partition("-")
    if not clock:
        days, clock = "0", days
    hours, minutes, seconds = (int(part) for part in clock.split(":"))
    return int(days) * 86400 + hours * 3600 + minutes * 60 + seconds

NETWORK_FAKE = r'''#!/bin/sh
printf '%s %s\n' "${0##*/}" "$*" >> "$SING_BOX_NETWORK_CALLS"
[ "${0##*/}" = ip ] && [ "$*" = "rule del pref 9001" ] || exit 0
count=0
[ ! -f "$SING_BOX_NETWORK_STATE" ] || read -r count < "$SING_BOX_NETWORK_STATE"
count=$((count + 1))
printf '%s\n' "$count" > "$SING_BOX_NETWORK_STATE"
[ "$count" -le 2 ]
'''

ROUTE_FAKE = r'''#!/bin/sh
iface=
[ ! -r "$SING_BOX_ROUTE_STATE" ] || iface=$(cat "$SING_BOX_ROUTE_STATE")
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

NETWORK_CALLS = [
    "iptables -t nat -D OUTPUT -j sing-box-output",
    "iptables -t nat -F sing-box-output",
    "iptables -t nat -X sing-box-output",
    "iptables -t filter -D INPUT -j sing-box-input",
    "iptables -t filter -F sing-box-input",
    "iptables -t filter -X sing-box-input",
    "ip rule del pref 9000",
    "ip rule del pref 9010",
    "ip rule del pref 9001",
    "ip rule del pref 9001",
    "ip rule del pref 9001",
]

FAKE_CORE = r'''#!/usr/bin/python3
import json
import os
import signal
import sys
import time

config = json.load(open(sys.argv[sys.argv.index("-c") + 1]))


def prefix(level):
    if not config.get("color", False):
        return ""
    if "--disable-color" in sys.argv:
        return level + " "
    return "\x1b[36m" + level + "\x1b[0m "

if sys.argv[1] == "check":
    print(prefix("INFO") + "fake check started", flush=True)
    time.sleep(config.get("check_delay", 0))
    if not config.get("valid", False):
        print(prefix("ERRO") + "fake core: invalid configuration marker", file=sys.stderr)
        raise SystemExit(1)
    print(prefix("INFO") + "fake check passed", flush=True)
    raise SystemExit(0)
if "run" in sys.argv:
    print(f"{prefix('INFO')}fake run pid={os.getpid()}", flush=True)
    if config.get("exit", False):
        time.sleep(config.get("exit_delay", 0))
        print("fake core: early run failure", file=sys.stderr)
        raise SystemExit(7)
    time.sleep(config.get("ready_delay", 0))
    if config.get("ready", True):
        print(prefix("INFO") + config.get("ready_marker", "sing-box started (fake)"), flush=True)
    if config.get("ignore_term", False):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    else:
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    while True:
        time.sleep(1)
'''


class LifecycleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="sing-box-test-")
        self.data = Path(self.temp.name) / "data"
        self.run_dir = self.data / "run"
        self.bin_dir = self.data / "bin"
        self.bin_dir.mkdir(parents=True)
        self.run_dir.mkdir()
        self.core = self.bin_dir / "sing-box"
        self.config = self.data / "config.json"
        self.log = self.run_dir / "startup.log"
        self.busybox = self.bin_dir / "busybox"
        self.busybox.write_text('#!/bin/sh\nshift 3\nexec sh "$@"\n')
        self.busybox.chmod(0o755)
        self.env = os.environ.copy()
        self.env.update(
            SING_BOX_DATA=str(self.data),
            SING_BOX_STARTUP_LOG=str(self.log),
            SING_BOX_BUSYBOX=str(self.busybox),
            SING_BOX_TICK="0.1",
            SING_BOX_WATCHDOG="0",
            PATH=f"{self.bin_dir}:{os.environ['PATH']}",
        )

    def tearDown(self):
        for pid in self.watchdog_pids() + self.fake_pids():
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

    def fake_pids(self, running_only=False):
        return [
            pid
            for pid, argv in self.live_processes()
            if str(self.core).encode() in argv and (not running_only or b"run" in argv)
        ]

    def watchdog_pids(self):
        return [
            pid
            for pid, argv in self.live_processes()
            if str(WATCHDOG).encode() in argv
        ]

    def install_core(self):
        self.core.write_text(FAKE_CORE)
        self.core.chmod(0o755)

    def write_config(self, **values):
        import json

        self.config.write_text(json.dumps(values))

    def install_network_fakes(self):
        self.network_calls = self.data / "network-calls"
        self.network_state = self.data / "network-state"
        self.env["SING_BOX_NETWORK_CALLS"] = str(self.network_calls)
        self.env["SING_BOX_NETWORK_STATE"] = str(self.network_state)
        for name in ("ip", "iptables"):
            command = self.bin_dir / name
            command.write_text(NETWORK_FAKE)
            command.chmod(0o755)

    def install_route_fakes(self, interface="wlan0"):
        self.route_state = self.data / "route-state"
        self.route_state.write_text(f"{interface}\n")
        self.env["SING_BOX_ROUTE_STATE"] = str(self.route_state)
        self.env["SING_BOX_WATCHDOG"] = "1"
        self.env["SING_BOX_WATCHDOG_TICK"] = "0.05"
        (self.bin_dir / "ip").write_text(ROUTE_FAKE)
        (self.bin_dir / "iptables").write_text("#!/bin/sh\nexit 0\n")
        for name in ("ip", "iptables"):
            (self.bin_dir / name).chmod(0o755)

    def wait_until(self, predicate, message, timeout=20):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            result = predicate()
            if result:
                return result
            time.sleep(0.05)
        self.fail(message)

    def running_pid(self):
        match = STATUS.fullmatch(self.cli("status").stdout.strip())
        return int(match.group(1)) if match else None

    def wait_for_new_pid(self, old, message):
        def changed():
            pid = self.running_pid()
            return pid if pid and pid != old else None

        return self.wait_until(changed, message)

    def assert_network_reconciled(self):
        calls = self.network_calls.read_text().splitlines() if self.network_calls.exists() else []
        self.assertEqual(calls, NETWORK_CALLS)

    def cli(self, command, *extra, env=None):
        return subprocess.run(
            ["sh", str(CTL), command, *extra],
            env=env or self.env,
            text=True,
            capture_output=True,
            timeout=20,
        )

    def assert_running(self, result):
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        match = STATUS.fullmatch(result.stdout.strip())
        self.assertIsNotNone(match, result.stdout)
        pid = int(match.group(1))
        self.assertTrue(self.process_alive(pid), f"PID {pid} is not alive")
        return pid

    @staticmethod
    def process_alive(pid):
        try:
            os.kill(pid, 0)
            stat = Path(f"/proc/{pid}/stat").read_text().rpartition(") ")[2]
            return bool(stat) and not stat.startswith("Z")
        except (FileNotFoundError, ProcessLookupError):
            return False

    def assert_failure(self, result, error):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertTrue(result.stdout.startswith(f"error={error} "), result.stdout)
        log_result = self.cli("startup-log")
        self.assertEqual(log_result.returncode, 0, log_result.stderr)
        self.assertIn(f"error={error} ", log_result.stdout)

    def test_missing_core_leaves_diagnostic(self):
        self.write_config(valid=True)
        result = self.cli("start")
        self.assert_failure(result, "core-missing")
        self.assertIn(str(self.core), self.cli("startup-log").stdout)

    def test_missing_config_leaves_diagnostic(self):
        self.install_core()
        result = self.cli("start")
        self.assert_failure(result, "config-missing")
        self.assertIn(str(self.config), self.cli("startup-log").stdout)

    def test_invalid_config_preserves_check_output(self):
        self.install_core()
        self.write_config(valid=False)
        result = self.cli("start")
        self.assert_failure(result, "config-invalid")
        self.assertIn("invalid configuration marker", self.cli("startup-log").stdout)

    def test_immediate_exit_preserves_run_output(self):
        self.install_core()
        self.write_config(valid=True, exit=True)
        result = self.cli("start")
        self.assert_failure(result, "process-exited")
        self.assertIn("early run failure", self.cli("startup-log").stdout)

    def test_delayed_exit_preserves_run_output(self):
        self.install_core()
        self.write_config(valid=True, exit=True, exit_delay=0.25)
        result = self.cli("start")
        self.assert_failure(result, "process-exited")
        self.assertIn("early run failure", self.cli("startup-log").stdout)
        self.assertEqual(self.fake_pids(running_only=True), [])

    def test_slow_start_waits_for_configured_ready_marker(self):
        self.install_core()
        self.env["SING_BOX_STARTUP_TIMEOUT"] = "5"
        self.env["SING_BOX_READY_MARKER"] = "custom core ready"
        self.write_config(valid=True, ready_delay=0.15, ready_marker="custom core ready")
        pid = self.assert_running(self.cli("start"))
        self.assertTrue(self.process_alive(pid))
        self.assertIn("custom core ready", self.cli("startup-log").stdout)

    def test_timeout_with_live_process_warns_and_succeeds(self):
        self.install_core()
        self.env["SING_BOX_STARTUP_TIMEOUT"] = "1"
        self.write_config(valid=True, ready=False)
        pid = self.assert_running(self.cli("start"))
        self.assertTrue(self.process_alive(pid))
        self.assertIn("warn=startup-timeout", self.cli("startup-log").stdout)

    def test_immediate_ready_returns_running(self):
        self.install_core()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        self.assertTrue(self.process_alive(pid))
        self.assertIn("sing-box started (fake)", self.cli("startup-log").stdout)

    def test_startup_log_has_no_color_escapes(self):
        self.install_core()
        self.write_config(valid=True, color=True)
        pid = self.assert_running(self.cli("start"))
        self.assertTrue(self.process_alive(pid))
        log = self.cli("startup-log").stdout
        self.assertNotIn("\x1b", log)
        self.assertIn("fake check passed", log)
        self.assertIn("sing-box started (fake)", log)

    def test_start_status_and_legacy_logs(self):
        self.install_core()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        status = self.cli("status")
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertRegex(
            status.stdout.strip(),
            rf"^state=running pid={pid} uptime=(?:[0-9]+-)?[0-9]{{2}}:[0-9]{{2}}:[0-9]{{2}}$",
        )

    def test_status_reports_how_long_the_core_has_run(self):
        self.install_core()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        time.sleep(2.5)
        status = self.cli("status")
        self.assertEqual(status.returncode, 0, status.stderr)
        match = STATUS.fullmatch(status.stdout.strip())
        self.assertIsNotNone(match, status.stdout)
        self.assertEqual(int(match.group(1)), pid)
        self.assertGreaterEqual(uptime_seconds(match.group(2)), 2, status.stdout)

    def test_restart_starts_the_uptime_over(self):
        self.install_core()
        self.write_config(valid=True)
        self.assert_running(self.cli("start"))
        time.sleep(2.5)
        pid = self.assert_running(self.cli("restart"))
        status = self.cli("status")
        match = STATUS.fullmatch(status.stdout.strip())
        self.assertIsNotNone(match, status.stdout)
        self.assertEqual(int(match.group(1)), pid)
        self.assertLess(uptime_seconds(match.group(2)), 2, status.stdout)
        log = self.cli("startup-log").stdout
        self.assertIn("fake check passed", log)
        self.assertIn(f"fake run pid={pid}", log)
        for name in ("ctl.log", "service.log", "action.log", "sing-box.log"):
            self.assertFalse((self.run_dir / name).exists(), name)

    def test_start_reconciles_network(self):
        self.install_core()
        self.install_network_fakes()
        self.write_config(valid=True)
        self.assert_running(self.cli("start"))
        self.assert_network_reconciled()

    def test_stale_stop_reconciles_network(self):
        self.install_network_fakes()
        result = self.cli("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "state=stopped")
        self.assert_network_reconciled()

    def test_forced_kill_stop_reconciles_network(self):
        self.install_core()
        self.install_network_fakes()
        self.write_config(valid=True, ignore_term=True)
        pid = self.assert_running(self.cli("start"))
        self.network_calls.write_text("")
        self.network_state.unlink()
        result = self.cli("stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "state=stopped")
        self.assertFalse(self.process_alive(pid))
        self.assert_network_reconciled()

    def test_pid_file_failure_kills_child_and_preserves_log(self):
        self.install_core()
        self.write_config(valid=True)
        (self.run_dir / "sing-box.pid.tmp").mkdir()
        result = self.cli("start")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.fake_pids(running_only=True), [])
        self.assert_failure(result, "pid-file-unwritable")
        self.assertIn("fake check passed", self.cli("startup-log").stdout)

    def test_unwritable_startup_log_reports_its_cause(self):
        self.install_core()
        self.write_config(valid=True)
        self.log.mkdir()
        result = self.cli("start")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertTrue(result.stdout.startswith("error=log-unwritable "), result.stdout)
        self.assertEqual(self.fake_pids(running_only=True), [])

    def test_unusable_run_directory_reports_its_cause(self):
        self.install_core()
        self.write_config(valid=True)
        self.run_dir.rmdir()
        self.run_dir.write_text("")
        result = self.cli("start")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertTrue(result.stdout.startswith("error=run-unwritable path="), result.stdout)
        self.assertEqual(self.fake_pids(running_only=True), [])

    def test_missing_flock_reports_its_cause(self):
        self.install_core()
        self.write_config(valid=True)
        flock = self.bin_dir / "flock"
        flock.write_text("#!/bin/sh\nexit 127\n")
        flock.chmod(0o755)
        result = self.cli("start")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertTrue(result.stdout.startswith("error=lock-unavailable "), result.stdout)
        self.assertEqual(self.fake_pids(running_only=True), [])

    def test_restart_reports_a_start_failure_after_stopping(self):
        self.install_core()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        self.write_config(valid=False)
        result = self.cli("restart")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertTrue(result.stdout.startswith("error=config-invalid "), result.stdout)
        self.assertFalse(self.process_alive(pid))
        self.assertEqual(self.cli("status").stdout.strip(), "state=stopped")

    def test_root_service_replaces_existing_process(self):
        self.install_core()
        self.write_config(valid=True)
        old_pid = self.assert_running(self.cli("start"))
        module = Path(self.temp.name) / "module"
        module.mkdir()
        (module / "service.sh").symlink_to(ROOT_SERVICE)
        ctl = module / "ctl.sh"
        ctl.write_text(f'#!/bin/sh\nexec sh "{CTL}" "$@"\n')
        ctl.chmod(0o755)
        result = subprocess.run(
            ["sh", str(module / "service.sh")],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
        )
        new_pid = self.assert_running(result)
        self.assertNotEqual(new_pid, old_pid)
        self.assertFalse(self.process_alive(old_pid))
        self.assertEqual(self.fake_pids(running_only=True), [new_pid])

    def unrelated_process(self):
        process = subprocess.Popen(["sleep", "30"])
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def test_stale_pid_file_never_adopts_unrelated_process(self):
        self.install_core()
        self.install_network_fakes()
        self.write_config(valid=True)
        victim = self.unrelated_process()
        for record in (f"{victim.pid}\n", f"{victim.pid} 0\n"):
            with self.subTest(record=record):
                (self.run_dir / "sing-box.pid").write_text(record)
                pid = self.assert_running(self.cli("start"))
                self.assertNotEqual(pid, victim.pid)
                self.assertEqual(self.fake_pids(running_only=True), [pid])
                self.assertIsNone(victim.poll())
                stopped = self.cli("stop")
                self.assertEqual(stopped.returncode, 0, stopped.stdout)

    def test_stale_pid_file_never_stops_unrelated_process(self):
        self.install_network_fakes()
        victim = self.unrelated_process()
        for record in (f"{victim.pid}\n", f"{victim.pid} 0\n"):
            with self.subTest(record=record):
                (self.run_dir / "sing-box.pid").write_text(record)
                result = self.cli("stop")
                self.assertEqual(result.returncode, 0, result.stdout)
                self.assertEqual(result.stdout.strip(), "state=stopped")
                self.assertIsNone(victim.poll())

    def test_legacy_pid_file_keeps_a_running_core_controllable(self):
        self.install_core()
        self.install_network_fakes()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        (self.run_dir / "sing-box.pid").write_text(f"{pid}\n")
        self.assertEqual(self.assert_running(self.cli("start")), pid)
        self.assertEqual(self.fake_pids(running_only=True), [pid])
        stopped = self.cli("stop")
        self.assertEqual(stopped.returncode, 0, stopped.stdout)
        self.assertFalse(self.process_alive(pid))

    def test_repeated_start_keeps_pid(self):
        self.install_core()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        self.assertEqual(self.assert_running(self.cli("start")), pid)
        self.assertEqual(self.fake_pids(running_only=True), [pid])

    def test_repeated_stop_is_idempotent(self):
        self.install_core()
        self.write_config(valid=True)
        pid = self.assert_running(self.cli("start"))
        for _ in range(2):
            result = self.cli("stop")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), "state=stopped")
        self.assertFalse(self.process_alive(pid))
        self.assertEqual(self.cli("status").stdout.strip(), "state=stopped")

    def test_restart_replaces_pid_and_log(self):
        self.install_core()
        self.write_config(valid=True)
        old_pid = self.assert_running(self.cli("start"))
        new_pid = self.assert_running(self.cli("restart"))
        self.assertNotEqual(new_pid, old_pid)
        self.assertFalse(self.process_alive(old_pid))
        self.assertEqual(self.fake_pids(running_only=True), [new_pid])
        log = self.cli("startup-log").stdout
        self.assertIn(f"fake run pid={new_pid}", log)
        self.assertNotIn(f"fake run pid={old_pid}", log)

    def test_concurrent_start_creates_one_core(self):
        self.install_core()
        self.write_config(valid=True)
        processes = [
            subprocess.Popen(
                ["sh", str(CTL), "start"],
                env=self.env,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            for _ in range(2)
        ]
        results = []
        for process in processes:
            stdout, stderr = process.communicate(timeout=20)
            results.append((process.returncode, stdout.strip(), stderr))
        pids = []
        for code, stdout, stderr in results:
            if code == 0:
                match = STATUS.fullmatch(stdout)
                self.assertIsNotNone(match, stderr + stdout)
                pids.append(int(match.group(1)))
            else:
                self.assertEqual(stdout, "error=busy", stderr + stdout)
        running = self.fake_pids(running_only=True)
        self.assertEqual(len(running), 1, results)
        self.assertTrue(not pids or all(pid == running[0] for pid in pids))

    def test_crash_releases_lock(self):
        self.install_core()
        self.write_config(valid=True, check_delay=3)
        process = subprocess.Popen(
            ["sh", str(CTL), "start"],
            env=self.env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self.log.exists() and "fake check started" in self.log.read_text():
                break
            self.assertIsNone(process.poll(), "start exited before acquiring the lock")
            time.sleep(0.02)
        else:
            self.fail("start did not reach config check")
        process.kill()
        process.communicate(timeout=5)
        self.write_config(valid=True)
        self.assert_running(self.cli("start"))

    def test_watchdog_tracks_the_default_route(self):
        self.install_core()
        self.write_config(valid=True)
        self.install_route_fakes("wlan0")
        pid = self.assert_running(self.cli("start"))
        self.assertEqual(self.assert_running(self.cli("start")), pid)
        time.sleep(0.3)
        self.assertEqual(len(self.watchdog_pids()), 1, "duplicate watchers survived")

        self.route_state.write_text("")
        self.wait_until(lambda: not self.process_alive(pid), "core kept running without a route")
        self.assertEqual(self.cli("status").stdout.strip(), "state=stopped")
        self.assertEqual(len(self.watchdog_pids()), 1, "watcher died with the route")

        self.route_state.write_text("wlan0\n")
        new_pid = self.wait_for_new_pid(pid, "core did not come back when the route returned")
        self.assertEqual(self.fake_pids(running_only=True), [new_pid])

    def test_user_stop_holds_until_ctl_start_resumes_management(self):
        self.install_core()
        self.write_config(valid=True)
        self.install_route_fakes("wlan0")
        pid = self.assert_running(self.cli("start"))
        stopped = self.cli("stop")
        self.assertEqual(stopped.returncode, 0, stopped.stdout)
        self.assertFalse(self.process_alive(pid))

        time.sleep(1)
        self.assertEqual(self.cli("status").stdout.strip(), "state=stopped")
        self.assertEqual(self.fake_pids(running_only=True), [])
        self.assertEqual(len(self.watchdog_pids()), 1, "watcher stopped instead of idling")

        automatic = self.env.copy()
        automatic["SING_BOX_SKIP_USER_INTENT"] = "1"
        automatic_start = self.cli("start", env=automatic)
        self.assertEqual(automatic_start.returncode, 0, automatic_start.stdout)
        self.assertEqual(automatic_start.stdout.strip(), "state=stopped")
        self.assertEqual(self.fake_pids(running_only=True), [])

        pid = self.assert_running(self.cli("start"))
        time.sleep(0.3)
        self.route_state.write_text("wlan1\n")
        new_pid = self.wait_for_new_pid(pid, "core kept the old interface")
        self.assertEqual(self.fake_pids(running_only=True), [new_pid])

    def test_watchdog_restarts_a_core_that_died_under_a_live_route(self):
        self.install_core()
        self.write_config(valid=True)
        self.install_route_fakes("wlan0")
        pid = self.assert_running(self.cli("start"))
        os.kill(pid, signal.SIGKILL)
        new_pid = self.wait_for_new_pid(pid, "dead core stayed dead")
        self.assertEqual(self.fake_pids(running_only=True), [new_pid])

    def test_status_and_stop_preserve_log(self):
        self.install_core()
        self.write_config(valid=True)
        self.assert_running(self.cli("start"))
        before = self.log.read_bytes()
        self.assert_running(self.cli("start"))
        self.assertEqual(self.cli("status").returncode, 0)
        self.assertEqual(self.cli("stop").returncode, 0)
        self.assertEqual(self.log.read_bytes(), before)
        self.assertEqual(self.cli("startup-log").stdout.encode(), before)

    def test_startup_log_limit_and_absence(self):
        result = self.cli("startup-log")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(result.stdout.strip(), f"error=log-missing log={self.log}")
        self.assertEqual(result.stderr, "")
        self.assertFalse(self.log.exists(), "reading a missing log must not create it")
        self.log.write_bytes(b"")
        result = self.cli("startup-log")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")
        original = bytes(range(256)) * 300 + b"last-byte-marker"
        self.log.write_bytes(original)
        result = subprocess.run(
            ["sh", str(CTL), "startup-log"],
            env=self.env,
            capture_output=True,
            timeout=5,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, original[-65536:])
        self.assertLessEqual(len(result.stdout), 65536)
        self.assertEqual(self.log.read_bytes(), original)

    def test_cli_rejects_invalid_arguments(self):
        for args in ((), ("unknown",), ("start", "extra")):
            result = subprocess.run(
                ["sh", str(CTL), *args],
                env=self.env,
                text=True,
                capture_output=True,
                timeout=5,
            )
            self.assertEqual(result.returncode, 2, args)
            self.assertIn("usage:", result.stderr)

    def test_cli_works_when_invoked_without_a_path(self):
        result = subprocess.run(
            ["sh", "ctl.sh", "status"],
            cwd=ROOT / "module",
            env=self.env,
            text=True,
            capture_output=True,
            timeout=5,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual(result.stdout, "state=stopped\n")


if __name__ == "__main__":
    unittest.main()

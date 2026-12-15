import runpy
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

drain = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/deploy/staging-api-drain.py"))


class StagingDrainTest(unittest.TestCase):
    def simulate(self, busy):
        self.now = 0

        def advance(seconds):
            self.now += seconds

        return drain["wait_for_idle"](lambda: busy(self.now), lambda: self.now, advance)

    def test_idle(self):
        self.assertTrue(self.simulate(lambda t: False))
        self.assertEqual(self.now, 5)

    def test_save_then_details(self):
        self.assertTrue(self.simulate(lambda t: t < 24 or 26 <= t < 30))
        self.assertEqual(self.now, 35)

    def test_new_request_during_quiet_window(self):
        self.assertTrue(self.simulate(lambda t: 4 <= t < 8))
        self.assertEqual(self.now, 13)

    def test_stuck_connection_is_bounded(self):
        self.assertFalse(self.simulate(lambda t: True))
        self.assertEqual(self.now, 300)

    @patch.object(subprocess, "check_output")
    def test_probe_is_staging_only_and_handles_failure(self, probe):
        probe.side_effect = [b"0 0 127.0.0.1:4018 127.0.0.1:42500", b"", OSError("missing ss")]
        self.assertTrue(drain["has_connections"]())
        probe.assert_called_once_with(
            ["/usr/bin/ss", "-Hnt", "state", "established", "sport = :4018"], timeout=3
        )
        self.assertFalse(drain["has_connections"]())
        self.assertFalse(drain["wait_for_idle"]())


if __name__ == "__main__":
    unittest.main()

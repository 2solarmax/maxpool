import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

HELPER = Path(__file__).with_name('claude-routing.py')
PROXY = 'http://127.0.0.1:3457'
CA = '/ca/rootCA.pem'


class ClaudeRoutingHelper(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.settings = self.home / '.claude' / 'settings.json'
        self.route = self.home / '.config' / 'rc-gate-route'
        self.env = {k: v for k, v in os.environ.items() if k != 'RC_GATE_ROUTE_FILE'}
        self.env['HOME'] = str(self.home)

    def run_helper(self, mode, check=True, env=None):
        result = subprocess.run(
            [sys.executable, str(HELPER), str(self.settings), mode, PROXY, CA],
            env=env or self.env, capture_output=True, text=True, timeout=10)
        if check:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def write_settings(self, text):
        self.settings.parent.mkdir(parents=True, exist_ok=True)
        self.settings.write_text(text)
        self.settings.chmod(0o640)

    def test_pool_and_direct_write_the_route_file_with_mode_0600_and_create_config_dir(self):
        self.write_settings('{"theme": "dark"}\n')
        self.assertFalse(self.route.parent.exists())
        self.run_helper('pool')
        self.assertEqual(self.route.read_text(), 'pool\n')
        self.assertEqual(stat.S_IMODE(self.route.stat().st_mode), 0o600)
        self.run_helper('direct')
        self.assertEqual(self.route.read_text(), 'direct\n')
        self.assertEqual(stat.S_IMODE(self.route.stat().st_mode), 0o600)
        self.assertEqual([p.name for p in self.route.parent.iterdir()], ['rc-gate-route'])

    def test_settings_edits_are_unchanged(self):
        original = '{\n  "theme": "dark",\n  "env": {\n    "KEEP": "1"\n  }\n}\n'
        self.write_settings(original)
        self.run_helper('pool')
        env = json.loads(self.settings.read_text())['env']
        self.assertEqual(env, {'KEEP': '1', 'HTTPS_PROXY': PROXY, 'NODE_EXTRA_CA_CERTS': CA,
                               'MAXBAR_CLAUDE_POOL_PROFILE': 'all'})
        self.assertEqual(stat.S_IMODE(self.settings.stat().st_mode), 0o640)
        self.run_helper('direct')
        self.assertEqual(self.settings.read_text(), original)

    def test_missing_settings_file_is_created_private(self):
        self.run_helper('pool')
        self.assertEqual(stat.S_IMODE(self.settings.stat().st_mode), 0o600)
        self.assertEqual(self.route.read_text(), 'pool\n')

    def test_route_file_env_override_is_honoured(self):
        target = self.home / 'elsewhere' / 'route'
        self.write_settings('{}\n')
        self.run_helper('direct', env={**self.env, 'RC_GATE_ROUTE_FILE': str(target)})
        self.assertEqual(target.read_text(), 'direct\n')
        self.assertFalse(self.route.exists())

    def test_unparseable_settings_change_nothing_and_fail(self):
        self.write_settings('{not json')
        result = self.run_helper('pool', check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.route.exists())
        self.assertEqual(self.settings.read_text(), '{not json')

    def test_route_write_failure_fails_and_leaves_settings_alone(self):
        original = '{"theme": "dark"}\n'
        self.write_settings(original)
        (self.home / '.config').write_text('a file, so the directory cannot be created')
        result = self.run_helper('pool', check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.settings.read_text(), original)

    def test_settings_write_failure_restores_the_previous_route(self):
        self.write_settings('{}\n')
        self.run_helper('direct')
        self.settings.parent.chmod(0o500)
        self.addCleanup(self.settings.parent.chmod, 0o700)
        if os.access(self.settings.parent, os.W_OK):
            self.skipTest('directory permissions are not enforced here')
        result = self.run_helper('pool', check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.route.read_text(), 'direct\n')


    def test_settings_write_failure_removes_a_route_file_that_did_not_exist(self):
        self.write_settings('{}\n')
        self.route.parent.mkdir(parents=True)
        self.settings.parent.chmod(0o500)
        self.addCleanup(self.settings.parent.chmod, 0o700)
        if os.access(self.settings.parent, os.W_OK):
            self.skipTest('directory permissions are not enforced here')
        result = self.run_helper('pool', check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.route.exists(), 'the rollback removes the route file it created')

    def test_an_unreadable_route_file_aborts_before_anything_is_written(self):
        original = '{"theme": "dark"}\n'
        self.write_settings(original)
        self.route.parent.mkdir(parents=True)
        self.route.write_text('direct\n')
        self.route.chmod(0o000)
        self.addCleanup(self.route.chmod, 0o600)
        if os.access(self.route, os.R_OK):
            self.skipTest('file permissions are not enforced here')
        result = self.run_helper('pool', check=False)
        self.assertNotEqual(result.returncode, 0)
        self.route.chmod(0o600)
        self.assertEqual(self.route.read_text(), 'direct\n', 'never deleted or replaced')
        self.assertEqual(self.settings.read_text(), original)


if __name__ == '__main__':
    unittest.main()

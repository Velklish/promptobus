import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('contained_job', Path(__file__).with_name('contained-service-job.py'))
job = importlib.util.module_from_spec(spec)
spec.loader.exec_module(job)


class CleanupEvidence(unittest.TestCase):
    def test_only_terminal_enrolled_generation_is_removed(self):
        with tempfile.TemporaryDirectory() as work, patch.object(job, 'dead', side_effect=lambda fd, _: fd != 4):
            for root_name in ('short', 'fallback'):
                root = Path(work) / root_name
                root.mkdir()
                owned, foreign = root / 'owned', root / 'foreign'
                for directory in (owned, foreign):
                    directory.mkdir(mode=0o700)
                launcher = {'pid': 2, 'birth': 'fixture'}
                entry = owned.stat()
                marker = {'schemaVersion': 2, 'phase': 'published', 'directory': str(owned),
                          'dev': entry.st_dev, 'ino': entry.st_ino, 'process': launcher}
                for directory in (owned, foreign):
                    file = directory / '.promptobus-service-fixture.json'
                    file.write_text(json.dumps(marker))
                    file.chmod(0o600)
                fd = os.open(owned, os.O_RDONLY)
                admission = job.Admission()
                admission.sealed = True
                wrapper = SimpleNamespace(poll=lambda: -signal.SIGKILL)
                handles = {'allocated': 1, 'init': 2, 'ready': 3}
                try:
                    def remove(directory, received):
                        return job.remove_if_terminal(admission, wrapper, received, directory, os.getuid(), launcher, fd)

                    self.assertFalse(remove(owned, {'allocated': 1, 'init': 2}), root_name + ': unknown daemon')
                    self.assertFalse(remove(owned, {**handles, 'ready': 4}), root_name + ': live daemon')
                    self.assertFalse(remove(foreign, handles), root_name + ': foreign generation')
                    self.assertTrue(owned.is_dir() and foreign.is_dir())
                    original = owned / '.promptobus-service-fixture.json'
                    original.write_text('invalid json')
                    self.assertFalse(remove(owned, handles), root_name + ': unreadable generation proof')
                    self.assertTrue(owned.is_dir())
                    original.write_text(json.dumps(marker))
                    self.assertTrue(remove(owned, handles))
                    self.assertFalse(owned.exists())
                    self.assertTrue(foreign.is_dir())
                finally:
                    os.close(fd)


if __name__ == '__main__':
    unittest.main()

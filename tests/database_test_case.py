"""Shared SQLite isolation for unit and API tests."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from app.core.memory_store import clear_store
from app.db.database import DEFAULT_DATABASE_URL, configure_database, new_session


class DatabaseTestCase(unittest.TestCase):
    """Give every test a temporary SQLite database instead of the user database."""

    def setUp(self):
        self._temporary_database_dir = TemporaryDirectory()
        database_file = Path(self._temporary_database_dir.name) / "sentinelops-test.db"
        configure_database(f"sqlite:///{database_file}")
        clear_store()
        self.session = new_session()

    def tearDown(self):
        self.session.close()
        configure_database(DEFAULT_DATABASE_URL, initialize=False)
        self._temporary_database_dir.cleanup()

"""Run the pinned synthetic school-structure export probe from the command line."""
import json
import sys

from backend.config import get_settings
from backend.database import Database
from backend.services.school_structure_probe import structure_probe


def run() -> int:
    settings = get_settings()
    database = Database(settings.database_path, settings.database_url)
    result = structure_probe(database, settings)
    print(json.dumps(result), file=sys.stdout if result["status"] == "passed" else sys.stderr)
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    if len(sys.argv) != 1:
        print(json.dumps({"status": "blocked", "phase": "arguments"}), file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(run())

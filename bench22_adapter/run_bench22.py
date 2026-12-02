"""Register the V6 product and invoke the unmodified official Bench 2.2 harness."""
import argparse
import importlib
import os
from pathlib import Path
import sys


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--harness", default=os.environ.get("BENCH22_HARNESS"),
                        help="Official benchmark-2.2/harness directory (or set BENCH22_HARNESS)")
    parser.add_argument("command", choices=("runner", "natural", "report"))
    parser.add_argument("args", nargs=argparse.REMAINDER, help="Arguments for the selected official command")
    parsed = parser.parse_args(argv)

    if parsed.harness:
        path = Path(parsed.harness).resolve()
        if not (path / "bench22" / "systems.py").is_file():
            parser.error("--harness must point to the official benchmark-2.2/harness directory")
        sys.path.insert(0, str(path))

    if not __package__:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from bench22.systems import REGISTRY
    from bench22_adapter.product_system import CheMemoryV6

    REGISTRY[CheMemoryV6.name] = CheMemoryV6
    command = importlib.import_module(f"bench22.{parsed.command}")
    sys.argv = [f"bench22.{parsed.command}", *parsed.args]
    return command.main()


if __name__ == "__main__":
    raise SystemExit(main())

# -*- coding: utf-8 -*-
"""CLI launcher that registers CheMemory22 into official bench22.systems.REGISTRY
and forwards execution to bench22.runner, bench22.natural, or bench22.report.

Example:
  python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness runner --release /path/to/benchmark-2.2/dataset --system che-memory --split dev --run dev-r1
  python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness runner --release /path/to/benchmark-2.2/dataset --system che-memory --split dev --run dev-r1 --sentinel
  python bench22_adapter/run_bench22.py --harness /path/to/benchmark-2.2/harness natural run --release /path/to/benchmark-2.2/dataset --natural /path/to/benchmark-2.2/dataset/natural --system che-memory --split dev --run dev-nat-r1
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path


def main(argv=None):
    ap = argparse.ArgumentParser(add_help=False)
    ap.add_argument("--harness", default=os.environ.get("BENCH22_HARNESS", ""), help="Path to benchmark-2.2/harness directory")
    known, rest = ap.parse_known_args(argv)
    if not rest or rest[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    sub = rest[0]
    sub_args = rest[1:]

    adapter_dir = str(Path(__file__).resolve().parent)
    if adapter_dir not in sys.path:
        sys.path.insert(0, adapter_dir)
    if known.harness:
        hpath = str(Path(known.harness).resolve())
        if hpath not in sys.path:
            sys.path.insert(0, hpath)

    from bench22 import systems as b22_systems
    from che_memory_system import CheMemory22
    from native_system import CheNativeR5
    from unified_system import CheMemoryUnified

    b22_systems.REGISTRY["che-memory-unified"] = CheMemoryUnified
    b22_systems.REGISTRY["che-memory"] = CheMemory22
    b22_systems.REGISTRY["che-native-r5"] = CheNativeR5

    sys.argv = [f"bench22.{sub}"] + sub_args
    if sub == "runner":
        from bench22 import runner
        return runner.main()
    if sub == "natural":
        from bench22 import natural
        return natural.main()
    if sub == "report":
        from bench22 import report
        return report.main()
    raise SystemExit(f"Unknown subcommand: {sub} (expected: runner | natural | report)")


if __name__ == "__main__":
    raise SystemExit(main())

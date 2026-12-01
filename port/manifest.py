#!/usr/bin/env python3
"""Write web/lode.json: the Lode release, and each engine's size, SHA-256 and,
for the multi-core engine, the size of the shared memory it imports (the page
creates that memory itself, so it needs the module's minimum).

    python3 port/manifest.py <lode tag> <single-core wasm> <multi-core wasm>
"""

import hashlib
import json
import sys


def leb(b, i):
    v = shift = 0
    while True:
        x = b[i]
        i += 1
        v |= (x & 0x7F) << shift
        shift += 7
        if x < 0x80:
            return v, i


def imported_memory(b):
    """(minimum, maximum) pages of the module's imported memory."""
    i = 8
    while i < len(b):
        sid = b[i]
        size, i = leb(b, i + 1)
        end = i + size
        if sid == 2:  # import section
            n, i = leb(b, i)
            for _ in range(n):
                for _ in range(2):  # module name, field name
                    ln, i = leb(b, i)
                    i += ln
                kind = b[i]
                i += 1
                if kind == 0:  # function: type index
                    _, i = leb(b, i)
                elif kind == 1:  # table: reftype, limits
                    flags = b[i + 1]
                    _, i = leb(b, i + 2)
                    if flags & 1:
                        _, i = leb(b, i)
                elif kind == 2:  # memory: limits
                    flags = b[i]
                    lo, i = leb(b, i + 1)
                    hi = None
                    if flags & 1:
                        hi, i = leb(b, i)
                    return lo, hi
                elif kind == 3:  # global: valtype, mutability
                    i += 2
                else:
                    sys.exit(f"manifest.py: unknown import kind {kind}")
        i = end
    sys.exit("manifest.py: the multi-core engine imports no memory")


def info(path):
    b = open(path, "rb").read()
    return b, {"sha256": hashlib.sha256(b).hexdigest(), "bytes": len(b)}


def main():
    tag, single, multi = sys.argv[1:4]
    _, one = info(single)
    mb, mt = info(multi)
    lo, hi = imported_memory(mb)
    mt["memory"] = [lo, hi]
    out = {"lode": tag, **one, "threads": {"file": "lode-mt.wasm", **mt}}
    print(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main()

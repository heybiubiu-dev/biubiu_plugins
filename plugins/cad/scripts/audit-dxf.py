# SPDX-License-Identifier: MIT
"""Independent reader; do not use ezdxf.recover or save the audited documents."""
import json
import sys
from pathlib import Path

import ezdxf
from ezdxf import units

source, output, handle = sys.argv[1:]
a = ezdxf.readfile(source)
b = ezdxf.readfile(output)
if (a.units, list(a.layouts.names()), list(a.blocks.block_names()), set(a.entitydb)) != (
    b.units, list(b.layouts.names()), list(b.blocks.block_names()), set(b.entitydb)
):
    raise ValueError("drawing identity or units changed")
old, new = a.entitydb[handle], b.entitydb[handle]
if old not in a.modelspace() or new not in b.modelspace() or old.dxftype() != "LINE":
    raise ValueError("not a model line")
factor = units.conversion_factor(a.units, units.MM)
for key in ("start", "end"):
    delta = (new.dxf.get(key) - old.dxf.get(key)) * factor
    if (delta - (10, 0, 0)).magnitude > 1e-6:
        raise ValueError("incorrect displacement")
# Require byte identity outside the two X values of this handle, including
# vendor extension records, block content, layer state and paper space.
def masked(path):
    lines = Path(path).read_bytes().split(b"\n")
    current = None
    count = 0
    for i in range(0, len(lines)-1, 2):
        code = lines[i].strip()
        if code == b"0":
            current = None
        if code == b"5":
            current = lines[i+1].strip().upper()
        if current == handle.encode() and code in (b"10", b"11"):
            lines[i+1] = b"_"
            count += 1
    if count != 2:
        raise ValueError("ambiguous coordinate spans")
    return lines

if masked(source) != masked(output):
    raise ValueError("non-target bytes changed")
before, after = a.audit(), b.audit()
print(json.dumps(dict(reader=ezdxf.__version__, sourceErrors=len(before.errors),
                      sourceFixes=len(before.fixes), errors=len(after.errors),
                      fixes=len(after.fixes), layouts=len(b.layouts), blocks=len(b.blocks))))

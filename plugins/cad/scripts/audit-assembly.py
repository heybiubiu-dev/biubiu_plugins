"""Read the assembly regression's 3MF without the plugin or its mesh library."""
from collections import Counter
from pathlib import Path
import sys
from xml.etree import ElementTree
from zipfile import ZipFile


def audit(filename):
    with ZipFile(filename) as archive:
        assert archive.testzip() is None
        data = archive.read("3D/3dmodel.model")
    model = ElementTree.fromstring(data)
    assert model.attrib["unit"] == "millimeter"
    objects = {o.attrib["id"]: o for o in model.findall("./{*}resources/{*}object")}
    builds = model.findall("./{*}build/{*}item")
    assert len(builds) == 1 and "transform" not in builds[0].attrib
    assembly = objects.pop(builds[0].attrib["objectid"])
    components = assembly.findall("./{*}components/{*}component")
    assert len(objects) == 2 and len(components) in (100, 1000)
    meshes = {}
    for key, obj in objects.items():
        vertices = obj.findall("./{*}mesh/{*}vertices/{*}vertex")
        triangles = obj.findall("./{*}mesh/{*}triangles/{*}triangle")
        for tri in triangles:
            assert all(0 <= int(tri.attrib[k]) < len(vertices) for k in ("v1", "v2", "v3"))
        meshes[key] = len(triangles)
    assert set(meshes.values()) == {12, 64}
    actual = Counter()
    for item in components:
        kind = meshes[item.attrib["objectid"]]
        pose = item.attrib.get("transform", "1 0 0 0 1 0 0 0 1 0 0 0")
        actual[kind, tuple(map(float, pose.split()))] += 1
    expected = Counter()
    for i in range(len(components) // 2):
        x, y = i % 10 * 20, i // 10 * 20
        c, s = [(1, 0), (0, 1), (-1, 0), (0, -1)][i % 4]
        for kind, offset in [(12, 0), (64, 6)]:
            expected[kind, (c, s, 0, -s, c, 0, 0, 0, 1, x+offset*c, y+offset*s, 0)] += 1
    assert actual == expected
    print(f"{Path(filename).parent.name}: 2 mesh definitions, {len(components)} component transforms OK")


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) < 2:
        raise SystemExit("Run without -O: python scripts/audit-assembly.py path/to/assembly.3mf")
    for filename in sys.argv[1:]:
        audit(filename)

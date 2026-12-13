"""Check the shipped rig and looping clips without a Blender installation."""
import json
import math
from pathlib import Path
import struct

base = Path(__file__).resolve().parents[1] / "review/character"
blob = (base / "chintu.glb").read_bytes()
magic, version, size, json_size, chunk_type = struct.unpack_from("<4sIIII", blob)
assert (magic, version, size, chunk_type) == (b"glTF", 2, len(blob), 0x4E4F534A)
gltf = json.loads(blob[20:20 + json_size])
binary = memoryview(blob)[28 + json_size:]

def samples(index):
    accessor = gltf["accessors"][index]
    view = gltf["bufferViews"][accessor["bufferView"]]
    count = {"SCALAR": 1, "VEC3": 3, "VEC4": 4}[accessor["type"]]
    assert accessor["componentType"] == 5126
    start = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
    stride = view.get("byteStride", count * 4)
    return [struct.unpack_from("<" + "f" * count, binary, start + i * stride)
            for i in range(accessor["count"])]

names = set("Idle Wave Walk Think Call ReadLedger Paint Code Write Listen Present Celebrate".split())
assert {a["name"] for a in gltf["animations"]} == names
assert len(gltf["skins"]) == 1
joints = gltf["skins"][0]["joints"]
assert len(joints) == 27
for clip in gltf["animations"]:
    moving = 0
    for channel in clip["channels"]:
        sampler = clip["samplers"][channel["sampler"]]
        times = samples(sampler["input"])
        values = samples(sampler["output"])
        assert times[0][0] == 0 and len(times) == len(values)
        assert all(t1 < t2 for t1, t2 in zip(times, times[1:]))
        assert all(math.isfinite(x) for value in values for x in value)
        first, last = values[0], values[-1]
        if channel["target"]["path"] == "rotation" and sum(x*y for x,y in zip(first,last)) < 0:
            last = tuple(-x for x in last)
        assert all(abs(x-y) < .0001 for x,y in zip(first,last)), (clip["name"], "loop seam")
        if any(max(abs(x-y) for x,y in zip(first,value)) > .003 for value in values):
            moving += 1
    assert moving >= 3
    assert (base / (clip["name"] + ".png")).is_file()
print(f"{len(joints)} skinned joints, {len(names)} seamless animations, {len(blob):,} GLB bytes.")

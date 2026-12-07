"""No slop in the program, the tests or what people read (tools/slop_check.py)."""

import importlib.util
import pathlib


def test_no_slop():
    path = pathlib.Path(__file__).parents[1] / "tools" / "slop_check.py"
    spec = importlib.util.spec_from_file_location("slop_check", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    found = mod.run()
    assert not found, "\n".join("%s:%d: %s: %s" % f for f in found)

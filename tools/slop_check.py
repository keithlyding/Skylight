"""Look for slop: what careless or machine-written changes leave behind, in the program and in
what people read. Every push runs it (tests/test_slop.py); by hand: python tools/slop_check.py

Python (custom_components/skylight, tools, tests):
- an error swallowed: a bare `except:`, or `except Exception` / `BaseException`, whose block
  neither re-raises, uses the error, logs, nor says on its `except` line why it may pass silently;
- a placeholder left in (the words a PLACEHOLDER check looks for: TODO and its kin, or lorem ipsum);
- print() in the integration (it talks through _LOGGER and the panel);
- an import nothing uses;
- a function or class of the integration nothing calls or names anywhere (Home Assistant's own
  entry points aside: async_setup_entry, websocket handlers, entity properties...);
- commented-out code;
- a block of 8 or more lines repeated;
- a test that checks nothing (no assertion), or asserts a constant or the same thing on both sides.

JavaScript (the panel's modules, the browser tests):
- placeholders, console.log (the panel uses console.warn / console.debug and the flight recorder),
- a `catch` that does nothing and doesn't say why (a comment inside the braces is the reason),
- commented-out code, a block of 8 or more lines repeated,
- a browser scenario that checks nothing (no eq / check call).

Text (README, docs): filler words ("seamless", "robust", "leverage", "utilize"...): it writes plainly.

A line may opt out with a comment `slop-ok: <why>` on it (or on the def of a function).
"""

import ast
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG = os.path.join(ROOT, "custom_components", "skylight")
SRC = os.path.join(PKG, "frontend", "src")

# names Home Assistant (or Python) calls on the integration itself
CALLED_BY_HA = re.compile(r"^(async_setup|async_setup_entry|async_unload_entry|async_migrate_entry|async_remove_entry|"
                          r"async_get_options_flow|async_get_config_entry_diagnostics|async_step_\w+|async_create_todo_item|"
                          r"async_update_todo_item|async_delete_todo_items|async_move_todo_item|\w+ConfigFlow$|\w*OptionsFlow\w*$|async_added_to_hass|"
                          r"async_will_remove_from_hass|async_update|async_get_events|async_press|async_turn_\w+|"
                          r"async_install|async_release_notes|ws_\w+|__\w+__$|state$|is_on$|name$|unique_id$|icon$|"
                          r"extra_state_attributes$|available$|device_info$|todo_items$|supported_features$|"
                          r"entity_category$|should_poll$|device_class$|native_value$|options$|translation_key$|"
                          r"installed_version$|latest_version$|title$|release_url$|in_progress$|update_percentage$|"
                          r"event_types$|native_unit_of_measurement$|url$|extra_restore_state_data$|mime_type$)")
FILLER = re.compile(r"\b(seamless(ly)?|robust(ly|ness)?|leverag(e|es|ed|ing)|utiliz(e|es|ed|ing|ation)|delve|"
                    r"effortless(ly)?|empower(s|ed|ing)?|streamlin(e|ed|es|ing)|rest assured|it's worth noting|"
                    r"elevate(s|d)? your|game[- ]chang|state[- ]of[- ]the[- ]art|best[- ]in[- ]class|supercharg|"
                    r"harness(es|ing)? the|revolutioni[sz])", re.I)
PLACEHOLDER = re.compile(r"\b(TODO|FIXME|XXX|HACK|TBD)\b|[Ll]orem ipsum")


def _files(folder, ext):
    if not os.path.isdir(folder):
        return []
    return sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(ext))


def _read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


def _rel(p):
    return os.path.relpath(p, ROOT).replace(os.sep, "/")


def _ok(line):
    return "slop-ok:" in line


class Report:
    def __init__(self):
        self.found = []

    def add(self, kind, path, line, what):
        self.found.append((kind, _rel(path), line, what))


# ----- Python -----

def swallowed(rep, files):
    broad = ("Exception", "BaseException")
    for p in files:
        src = _read(p)
        lines = src.splitlines()
        for n in ast.walk(ast.parse(src)):
            if not isinstance(n, ast.ExceptHandler):
                continue
            t = n.type
            if t is not None and not (isinstance(t, ast.Name) and t.id in broad):
                continue
            body = ast.dump(ast.Module(body=n.body, type_ignores=[]))
            reraises = any(isinstance(b, ast.Raise) for b in ast.walk(ast.Module(body=n.body, type_ignores=[])))
            uses = n.name is not None and re.search(r"Name\(id='%s'" % n.name, body)
            tells = re.search(r"attr='(debug|info|warning|error|exception|critical|send_error|send_message|append)'", body)
            line = lines[n.lineno - 1]
            if not (reraises or uses or tells or "#" in line or _ok(line)):
                rep.add("swallowed error", p, n.lineno, "broad except that passes silently, with no reason on its line")


def placeholders(rep, files):
    for p in files:
        for i, line in enumerate(_read(p).splitlines(), 1):
            if PLACEHOLDER.search(line) and not _ok(line) and "PLACEHOLDER" not in line:
                rep.add("placeholder", p, i, line.strip()[:90])


def prints(rep, files):
    for p in files:
        src = _read(p)
        for n in ast.walk(ast.parse(src)):
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "print":
                line = src.splitlines()[n.lineno - 1]
                if not _ok(line):
                    rep.add("print", p, n.lineno, line.strip()[:90])


def unused_imports(rep, files):
    for p in files:
        if p.endswith("__init__.py"):
            continue
        src = _read(p)
        lines = src.splitlines()
        tree = ast.parse(src)
        names = {}
        for n in ast.walk(tree):
            if isinstance(n, ast.Import):
                for a in n.names:
                    names[(a.asname or a.name).split(".")[0]] = n.lineno
            elif isinstance(n, ast.ImportFrom):
                for a in n.names:
                    names[a.asname or a.name] = n.lineno
        used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
        used |= {n.value.id for n in ast.walk(tree) if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)}
        strings = " ".join(n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str))
        for k, ln in names.items():
            line = lines[ln - 1]
            if k in used or "noqa" in line or _ok(line) or re.search(r"\b%s\b" % re.escape(k), strings) or k == "annotations":
                continue
            rep.add("unused import", p, ln, k)


def dead_code(rep, pkg_files, everything):
    import collections
    words = collections.Counter(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", "\n".join(_read(p) for p in everything)))
    for p in pkg_files:
        src = _read(p)
        lines = src.splitlines()
        tree = ast.parse(src)
        for n in tree.body:
            todo = []
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                todo.append((n, n.name))
            if isinstance(n, ast.ClassDef):
                todo += [(m, n.name + "." + m.name) for m in n.body if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef))]
            for d, label in todo:
                name = d.name
                if CALLED_BY_HA.search(name) or _ok(lines[d.lineno - 1]):
                    continue
                if words[name] <= 1:
                    rep.add("dead code", p, d.lineno, label + " is never used")


def empty_tests(rep, files):
    checks = re.compile(r"Assert|assert|raises|fail\(|pytest\.")
    for p in files:
        tree = ast.parse(_read(p))
        for n in ast.walk(tree):
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name.startswith("test"):
                if not checks.search(ast.dump(n)):
                    rep.add("test checks nothing", p, n.lineno, n.name)
            if isinstance(n, ast.Assert):
                t = n.test
                if isinstance(t, ast.Constant) and t.value:
                    rep.add("test checks nothing", p, n.lineno, "assert of a constant")
                if isinstance(t, ast.Compare) and len(t.ops) == 1 and isinstance(t.ops[0], (ast.Eq, ast.Is, ast.GtE, ast.LtE)) \
                        and ast.dump(t.left) == ast.dump(t.comparators[0]):
                    rep.add("test checks nothing", p, n.lineno, "assert of the same thing on both sides")
                if isinstance(t, ast.BoolOp) and isinstance(t.op, ast.Or) and any(isinstance(v, ast.Constant) and v.value for v in t.values):
                    rep.add("test checks nothing", p, n.lineno, "assert of `or` a true constant")


def commented_code_py(rep, files):
    code = re.compile(r"^(def |class |import |from \w+ import |return\b|if .*:$|for .*:$|while .*:$|self\.\w+\s*=|\w+\s*=\s*\S|\w+\(.*\)$)")
    for p in files:
        for i, line in enumerate(_read(p).splitlines(), 1):
            s = line.strip()
            if not s.startswith("#") or s.startswith(("# (", "#!")) or _ok(s):
                continue
            body = s.lstrip("#").strip()
            if code.match(body):
                try:
                    ast.parse(body + (" pass" if body.endswith(":") else ""))
                except SyntaxError:
                    continue
                rep.add("commented-out code", p, i, body[:90])


def repeated_blocks(rep, files, n=8, size=240):
    seen = {}
    for p in files:
        norm = []
        for i, line in enumerate(_read(p).splitlines(), 1):
            s = line.split("#")[0].strip() if p.endswith(".py") else line.strip()
            if len(s) > 3 and not s.startswith(('"""', "'''", "//", "/*", "*", "import ", "from ")):  # (import lists repeat by nature)
                norm.append((i, re.sub(r"\s+", " ", s)))
        last = None
        for k in range(len(norm) - n + 1):
            block = "\n".join(t for _i, t in norm[k:k + n])
            if len(block) < size:
                continue
            first = seen.get(block)
            if first is None:
                seen[block] = (p, norm[k][0])
            elif last is None or norm[k][0] > last + n:
                rep.add("repeated block", p, norm[k][0], "%d lines also at %s:%d" % (n, _rel(first[0]), first[1]))
                last = norm[k][0]


# ----- JavaScript -----

def js_checks(rep, files, tests):
    code = re.compile(r"^(const |let |var |return\b|if \(|for \(|while \(|this\.\w+\s*=\s*\S|\w+\(.*\);?$|await |case )")
    for p in files + tests:
        src = _read(p)
        lines = src.splitlines()
        for i, line in enumerate(lines, 1):
            if _ok(line):
                continue
            if "console.log(" in line and p in files:
                rep.add("console.log", p, i, line.strip()[:90])
            m = re.search(r"catch\s*(\(\s*\w*\s*\))?\s*\{\s*\}", line)
            if m:
                rep.add("swallowed error", p, i, "empty catch with no reason inside the braces")
            s = line.strip()
            if s.startswith("//") and not s.startswith(("// (", "//!")):
                body = s.lstrip("/").strip()
                if code.match(body) and (body.endswith((";", "{", "}")) or re.match(r"^\w+\(.*\);?$", body)):
                    rep.add("commented-out code", p, i, body[:90])
    checks = re.compile(r"\b(eq|check)\(")
    for p in tests:
        src = _read(p)
        for m in re.finditer(r"^  async (\w+)\(browser, base\) \{\n(.*?)^  \},", src, re.S | re.M):
            if not checks.search(m.group(2)):
                rep.add("test checks nothing", p, src[:m.start()].count("\n") + 1, m.group(1))


def filler(rep, files):
    for p in files:
        for i, line in enumerate(_read(p).splitlines(), 1):
            m = FILLER.search(line)
            if m and not _ok(line):
                rep.add("filler word", p, i, "%r in: %s" % (m.group(0), line.strip()[:80]))


def run():
    pkg = _files(PKG, ".py")
    tools = _files(os.path.join(ROOT, "tools"), ".py")
    tests = _files(os.path.join(ROOT, "tests"), ".py")
    js = _files(SRC, ".js") + _files(os.path.join(PKG, "frontend"), ".js")
    js_tests = _files(os.path.join(ROOT, "tests", "e2e"), ".mjs")
    people = [os.path.join(ROOT, "README.md")] + _files(os.path.join(ROOT, "docs"), ".md")
    rep = Report()
    swallowed(rep, pkg + tools)
    placeholders(rep, pkg + tools + tests + js + js_tests + [p for p in people if os.path.exists(p)])
    prints(rep, pkg)
    unused_imports(rep, pkg + tools + tests)
    dead_code(rep, pkg, pkg + tools + tests)
    empty_tests(rep, tests)
    commented_code_py(rep, pkg + tools + tests)
    repeated_blocks(rep, pkg + js)
    js_checks(rep, js, js_tests)
    filler(rep, [p for p in people if os.path.exists(p)])
    return rep.found


def main():
    found = run()
    for kind, path, line, what in found:
        print("%s:%d: %s: %s" % (path, line, kind, what))  # slop-ok: the report itself
    print("%d piece(s) of slop" % len(found))  # slop-ok: the report itself
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())

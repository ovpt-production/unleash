"""Quick Start contracts on inert synthetic profiles. No build or daemon."""
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
MAKE = shutil.which("make")


def projected(directory, profile, *, file_name=".env", env=None, options=(), target="quickstart"):
    """Read the real Makefile, stopping at its dry-run rendering of a nonrecursive recipe."""
    base = Path(directory)
    source = (ROOT / "Makefile").read_text()
    recipe = re.search(r"^" + re.escape(target) + r":[^\n]*\n(\t[^\n]+)", source, re.M)
    assert recipe and "$(MAKE)" not in recipe[1] and not recipe[1].lstrip().startswith("+")
    (base / "Makefile").write_text(source)
    (base / file_name).write_text(profile)
    process = subprocess.run(
        [MAKE, "-n", "--no-print-directory", target, *options],
        cwd=base,
        env={"PATH": os.environ["PATH"], "HOME": str(base), "TMPDIR": str(base),
             "PYTHONDONTWRITEBYTECODE": "1", **(env or {})},
        capture_output=True, timeout=12, text=True,
    )
    if process.returncode:
        raise AssertionError(f"make returned {process.returncode} before rendering {target}")
    return shlex.split(process.stdout)


def variables(command):
    return {p.split("=", 1)[0]: p.split("=", 1)[1] for p in command if "=" in p}


class Profile(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="m338f-")))

    def test_profile_values_reach_quickstart_011(self):
        cmd = projected(self.home, "WEB_PORT=7548\nPROFILE=release\nDATA_ROOT=$"+"{HOME}/maquettes\n")
        self.assertEqual(cmd[-1], "quickstart")
        self.assertTrue(cmd[-2].endswith("/tools/make/daemon.sh"))
        actual = variables(cmd)
        self.assertEqual((actual["PROFILE"], actual["WEB_PORT"], actual["DATA_ROOT"]),
                         ("release", "7548", str(self.home / "maquettes")))

    def test_empty_profile_documented_defaults(self):
        v = variables(projected(self.home, ""))
        self.assertEqual((v["PROFILE"],v["WEB_PORT"], v["LEVEL"]), ("debug","7432","simple"))

    def test_assignment_prefix_and_duplicates(self):
        v = variables(projected(self.home, "export WEB_PORT=7456\nWEB_PORT=7528 # revue\n"))
        self.assertEqual(v["WEB_PORT"], "7528")

    def test_explicit_environment_wins(self):
        v = variables(projected(self.home,"WEB_PORT=7550\n", env={"WEB_PORT": "7547"}))
        self.assertEqual(v["WEB_PORT"], "7547")

    def test_explicit_make_options_win(self):
        v = variables(projected(self.home, "WEB_PORT=7550\n", env={"WEB_PORT": "7547"},
                                options=["WEB_PORT=7540"]))
        self.assertEqual(v["WEB_PORT"], "7540")

    def test_quoted_spaces_in_data_directory(self):
        v = variables(projected(self.home, 'DATA_ROOT="' + str(self.home) + '/le dossier"\n'))
        self.assertEqual(v["DATA_ROOT"], str(self.home / "le dossier"))

    def test_quoted_hash_in_data_directory(self):
        v = variables(projected(self.home, 'DATA_ROOT="' + str(self.home) + '/le dossier #2"\n'))
        self.assertEqual(v["DATA_ROOT"], str(self.home / "le dossier #2"))

    def test_quoted_value_with_following_comment(self):
        cmd = projected(self.home, 'DATA_ROOT="' + str(self.home) + '/le dossier" # copie\n')
        self.assertEqual(variables(cmd)["DATA_ROOT"], str(self.home / "le dossier"))
        self.assertEqual(cmd[-1], "quickstart")

    def test_checkout_with_spaces(self):
        directory = self.home / "My projects"
        directory.mkdir()
        v = variables(projected(directory, "WEB_PORT=7548\nPROFILE=release\n"))
        self.assertEqual((v["WEB_PORT"], v["PROFILE"]), ("7548", "release"))

    def test_override_path_with_spaces(self):
        v = variables(projected(self.home, "WEB_PORT=7548\n",
                                file_name=".env local", options=["DOTENV_FILE=.env local"]))
        self.assertEqual(v["WEB_PORT"], "7548")

    def test_override_path_without_spaces(self):
        v = variables(projected(self.home, "WEB_PORT=7548\n",
                                file_name=".env-local", options=["DOTENV_FILE=.env-local"]))
        self.assertEqual(v["WEB_PORT"], "7548")

    def test_level_from_file_selects_complete(self):
        cmd = projected(self.home, "LEVEL=complete\n", target="demo-workflow")
        self.assertEqual(cmd[cmd.index("--level")+1], "complete")
        self.assertNotIn("--full", cmd)

    def test_level_on_command_line_selects_simple(self):
        cmd = projected(self.home, "LEVEL=complete\n", target="demo", options=["LEVEL=simple"])
        self.assertEqual(cmd[cmd.index("--level")+1], "simple")
        self.assertIn("--full", cmd)

    def test_compose_port_is_distinct_from_local(self):
        v = variables(projected(self.home, "DOCKER_WEB_PORT=17500\n", target="up-web-docker"))
        self.assertEqual((v["DOCKER_WEB_PORT"], v["WEB_PORT"]), ("17500", "7432"))

    def test_declared_examples_match_repository(self):
        p = ROOT / "README.md"
        modes = p.read_text().split("## Quel mode lancer ?",1)[1].split("\n---",1)[0]
        paths = re.findall(r"\]\((examples/env/[^)]+\.example)\)", modes)
        self.assertGreaterEqual(len(paths), 4)
        self.assertEqual([x for x in paths if not (ROOT / x).is_file()], [])

    def test_contribution_links_012(self):
        source=ROOT / "CONTRIBUTING.md"
        links=[x.split("#")[0] for x in re.findall(r"\]\(([^ )]+)",source.read_text()) if ":" not in x]
        self.assertGreater(len(links),0)
        self.assertEqual([x for x in links if x and not (ROOT/x).exists()],[])


def doctor_fragment(scope, tools, gui=False):
    """Execute only the version checks from doctor.sh. All programs here are stubs."""
    txt=(ROOT/"tools/make/doctor.sh").read_text()
    block=txt[txt.index("if command -v node"):txt.index('echo "2. Cache')]
    assert "docker" not in block and "cargo " not in block
    tmp=Path(scope)
    for name,val in tools.items():
        p=tmp/name
        p.write_text("#!/bin/sh\n"+ ("exit 42" if val is None else "printf '%s\\n' "+shlex.quote(val))+"\n")
        p.chmod(0o700)
    env={"PATH":str(tmp),"HOME":str(tmp)}
    if gui:
        env["UNLEASH_HOST_GUI_WORK_DIR"]=str(tmp/"interface")
    rc=subprocess.run(["/bin/sh","-eu"], input="errors=0\nok(){ :; }\nfail(){ errors=$((errors+1)); }\n"+block+"\nexit \"$errors\"\n",
                      capture_output=True, text=True, timeout=8, env=env)
    if rc.stderr:
        raise AssertionError("Unexpected output from the isolated tool diagnostics")
    return rc.returncode


class Doctor(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="m338f-tools-")))
        self.tools = {"node":"v22.23.5","pnpm":"10.34.9","python3":"Python 3.14.6",
                      "curl":"stub","openssl":"stub"}

    def test_plain_checkout(self):
        self.assertEqual(doctor_fragment(self.home,self.tools),0)

    def test_copy_dependency_required_B014(self):
        self.assertNotEqual(doctor_fragment(self.home,self.tools,True),0)

    def test_copy_dependency_present(self):
        self.assertEqual(doctor_fragment(self.home,self.tools|{"rsync":"stub"},True),0)

    def test_failed_package_manager_B015(self):
        self.assertNotEqual(doctor_fragment(self.home,self.tools|{"pnpm":None}),0)

    def test_empty_package_manager(self):
        self.assertNotEqual(doctor_fragment(self.home,self.tools|{"pnpm":""}),0)

    def test_missing_node(self):
        del self.tools["node"]
        self.assertNotEqual(doctor_fragment(self.home,self.tools),0)

    def test_too_old_node(self):
        data=(ROOT/"apps/gui-renderer/pnpm-lock.yaml").read_text()
        self.assertTrue(re.search(r"(?s)\n  vite@7\.[^:]+:\n.{0,400}?engines: \{node: \^20\.19\.0 \|\| >=22\.12\.0\}",data))
        self.assertNotEqual(doctor_fragment(self.home,self.tools|{"node":"v20.18.1"}),0,
                            "Vite requires Node 20.19+ on this major")

    def test_too_old_python(self):
        text=(ROOT/"tools/make/doctor.sh").read_text()
        self.assertIn("Python >= 3.10", text)
        self.assertNotEqual(doctor_fragment(self.home,self.tools|{"python3":"Python 3.8.10"}),0,
                            "doctor itself declares the Python 3.10 minimum")



class Channels(unittest.TestCase):
    def setUp(self):
        self.home=Path(self.enterContext(tempfile.TemporaryDirectory(prefix="m338f-modes-")))

    def test_mysql_is_a_barrier_not_an_installation(self):
        cmd=projected(self.home,"",target="up-mysql")
        self.assertTrue(cmd[-2].endswith("tools/make/modes.sh"))
        self.assertEqual(cmd[-1],"up-mysql")
        barrier=(ROOT/"tools/make/modes.sh").read_text().split("cmd_up_mysql() {",1)[1].split("\n}",1)[0]
        self.assertIn("t_f001_006_startup_barrier",barrier)
        schema=(ROOT/"crates/unleash-store/src/mysql/schema.sql").read_text()
        self.assertEqual(len(re.findall("^CREATE TABLE",schema,re.M)),10)
        self.assertTrue((ROOT/"crates/unleash-daemon/tests/t_f001_006_startup_barrier.rs").is_file())
        self.assertNotIn("compose up",barrier)

    def test_public_web_port_matches_the_container_mapping(self):
        cmd=projected(self.home,"",target="up-web-docker")
        host=variables(cmd)["DOCKER_WEB_PORT"]
        mapping=(ROOT/"deploy/web/compose.local.yaml").read_text()
        self.assertIn("127.0.0.1:$"+"{DOCKER_WEB_PORT:-"+host+"}:7432",mapping)
        self.assertEqual(host,"17433")

    def selection(self,paths):
        # Only the list splitting and file predicate are evaluated on empty
        # fixture files. No setup scripts, external client or service.
        src=(ROOT/"tools/make/modes.sh").read_text()
        fragment=src[src.index("    old_ifs=$IFS"):src.index('    return "$kc_found"')]
        self.assertNotIn("kubectl",fragment)
        self.assertNotIn("apply ",fragment)
        return subprocess.run(["/bin/sh","-eu","-c",'raw_kc="$1"\n'+fragment+'\nexit "$kc_found"\n',
                               "fixture",os.pathsep.join(map(str,paths))],cwd=self.home,
                              env={"HOME":str(self.home),"PATH":str(self.home)},capture_output=True,timeout=4).returncode

    def test_kubernetes_two_fixture_files_B016(self):
        p=self.home/"first"
        q=self.home/"second"
        p.touch()
        q.touch()
        self.assertEqual(self.selection([p,q]),0)

    def test_kubernetes_only_second_file_exists_B016(self):
        p=self.home/"first"
        q=self.home/"shared folder"
        q.touch()
        self.assertEqual(self.selection([p,q]),0)

    def test_kubernetes_missing_files_do_not_count(self):
        self.assertEqual(self.selection([self.home/"missing",self.home/"absent"]),1)

    def test_kubernetes_path_order_B017(self):
        src=(ROOT/"tools/make/modes.sh").read_text()
        routine=src.split("cmd_k8s_dry_run() {",1)[1].split("\n}",1)[0]
        self.assertLess(routine.index("load_homelab_k8s_env"),routine.index("command -v kubectl"))
        self.assertEqual(routine.count("--dry-run=server -k"),2)
        for role in ("dev","qa"):
            self.assertTrue((ROOT/f"deploy/k8s/overlays/{role}/kustomization.yaml").is_file())

    def test_selected_web_port_remains_the_status_target(self):
        guide=(ROOT/"docs/quickstart.md").read_text()
        tip=re.search(r"^> make quickstart (WEB_PORT=\d+)$",guide,re.M)
        self.assertIsNotNone(tip)
        first=variables(projected(self.home,"",options=[tip[1]]))
        self.assertEqual(first["WEB_PORT"],"7442")
        nxt=re.search(r"^\s*make status( WEB_PORT=\d+)?[ \t]*$",guide[tip.end():],re.M)
        self.assertIsNotNone(nxt)
        second=variables(projected(self.home,"",options=shlex.split(nxt[1] or ""),target="status"))
        self.assertEqual(second["WEB_PORT"],first["WEB_PORT"],"the published status recipe inspects another port")

    def test_profile_keeps_the_status_target(self):
        data="WEB_PORT=7442\n"
        cmd=projected(self.home,data,target="status")
        self.assertEqual(variables(cmd)["WEB_PORT"],"7442")

    def test_model_name_defaults_013(self):
        for f in ["tools/make/demo.py","tools/e2e/setup_quick_test_pack.py"]:
            with self.subTest(path=f):
                models=re.findall(r"\bgemini-[0-9][a-z0-9.-]*",(ROOT/f).read_text())
                self.assertIn("gemini-3.5-flash-lite",models)
                self.assertNotIn("gemini-2.5-flash",models)


if __name__=="__main__":
    unittest.main(verbosity=2)


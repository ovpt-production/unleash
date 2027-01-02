# SPDX-License-Identifier: Apache-2.0
"""Hermetic execution of the real Make -> daemon/modes/build shell paths.
The fixture PATH contains only basic host utilities and explicit recorders.
No server, container, network socket, install step or Rust build is used.
"""
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
MAKE=shutil.which("make")


class SourceCheckout(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home=self.home=Path(tmp.name)
        self.root=home/"oss"
        self.path=home/"bin"
        self.path.mkdir()
        for rel in ["Makefile","rust-toolchain.toml","tools/bench/env.sh","apps/gui-renderer/package.json"]:
            dest=self.root/rel
            dest.parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(ROOT/rel,dest)
        shutil.copytree(ROOT/"tools/make",self.root/"tools/make")
        for tool in ("sh","dirname","sed","uname","grep","head","mkdir","cat"):
            (self.path/tool).symlink_to(shutil.which(tool))
        self.recorder("python3",'if [ "$1" = "-" ]; then exit 1; fi\nexec "$PY_BIN" "$@"')
        self.recorder("rustc",'echo "rustc 1.94.1"')
        self.recorder("node",'echo "v22.23.5"')
        self.recorder("pnpm",'test "$1" = "--version" || exit 91\necho 10.34.9')
        self.recorder("cargo",'''printf "%s|%s|%s|%s|%s\n" "$1" "$PROFILE" "$WEB_PORT" "$DATA_ROOT" "$CARGO_TARGET_DIR" > "$HOME/compile"
exit "${STOP_BEFORE_COMPILE:-91}"''')
        self.recorder("kubectl",'echo "$*" >> "$HOME/kube-invocations"')
        for tool in ("curl","openssl"):
            self.recorder(tool,"exit 91")
        self.env={"HOME":str(home),"PATH":str(self.path),"TMPDIR":str(home),"PY_BIN":sys.executable,
                  "UNLEASH_HOST_CARGO_TARGET_DIR":str(home/"cargo"),
                  "UNLEASH_HOST_GUI_WORK_DIR":str(home/"gui"),
                  "UNLEASH_HOST_PNPM_STORE":str(home/"pnpm")}

    def recorder(self,name,code):
        path=self.path/name
        path.write_text("#!/bin/sh\nset -eu\n"+code+"\n")
        path.chmod(0o700)

    def invoke(self,target,**custom):
        result=subprocess.run([MAKE,target],env=self.env|custom,cwd=self.root,stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT,text=True,timeout=10)
        return result.returncode,result.stdout.replace(str(self.home),"<fixture>")

    def test_explicit_environment_reaches_the_compiler(self):
        code,_=self.invoke("quickstart",WEB_PORT="7528",PROFILE="release",DATA_ROOT=str(self.home/"chosen"))
        self.assertNotEqual(code,0) # the recorder stops before building
        self.assertEqual((self.home/"compile").read_text().split("|")[1:4],["release","7528",str(self.home/"chosen")])

    def test_v1_011_dotenv_through_real_build_script(self):
        (self.root/".env").write_text("WEB_PORT=7528\nPROFILE=release\n")
        code,_=self.invoke("quickstart")
        self.assertNotEqual(code,0)
        self.assertEqual((self.home/"compile").read_text().split("|")[1:3],["release","7528"])

    def test_B014_doctor_detects_missing_frontend_copy_utility(self):
        code,output=self.invoke("doctor")
        result,details=self.invoke("quickstart",STOP_BEFORE_COMPILE="0")
        self.assertNotEqual(result,0)
        self.assertIn("rsync",details)
        self.assertNotEqual(code,0,"doctor declared an incomplete toolchain ready: "+output.splitlines()[-1])

    def test_B015_doctor_rejects_nonfunctional_package_manager(self):
        self.recorder("pnpm","exit 42")
        code,output=self.invoke("doctor")
        self.assertNotEqual(code,0,"pnpm --version failed but doctor said: "+output.splitlines()[-1])

    def test_single_config_schedules_both_server_dry_runs(self):
        file=self.home/"first"
        file.touch()
        code,_=self.invoke("k8s-dry-run",KUBECONFIG=str(file))
        self.assertEqual(code,0)
        calls=(self.home/"kube-invocations").read_text().splitlines()
        self.assertEqual([x.split()[1] for x in calls if "--dry-run=server" in x],["dev","qa"])

    def test_B016_standard_config_list_keeps_both_server_dry_runs(self):
        files=[self.home/"first",self.home/"second"]
        for file in files:
            file.touch()
        code,output=self.invoke("k8s-dry-run",KUBECONFIG=os.pathsep.join(map(str,files)))
        self.assertEqual(code,0)
        calls=(self.home/"kube-invocations").read_text().splitlines()
        self.assertEqual([x.split()[1] for x in calls if "--dry-run=server" in x],["dev","qa"],output.splitlines()[-1])

    def test_B017_sourced_kubectl_is_loaded_before_its_presence_is_checked(self):
        local=self.home/"homelab-k8s"
        local.mkdir()
        (self.path/"kubectl").rename(local/"kubectl")
        (local/"env.sh").write_text('export PATH="$HOME/homelab-k8s:$PATH"\n')
        code,output=self.invoke("k8s-dry-run")
        self.assertEqual(code,0,output)


if __name__=="__main__":
    unittest.main()

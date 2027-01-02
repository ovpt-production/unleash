"""Cross-check a closure predicate with unchanged business data after reloading."""
from pathlib import Path
import tempfile
import os
import subprocess
import unittest


CRATES=Path(__file__).resolve().parents[2]


def part(text, start, end):
    lo=text.index(start)
    return text[lo:text.index(end,lo)]


class Replay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        harness=CRATES/"unleash-harness/src"
        replay=(harness/"engine/automation/replay.rs").read_text()
        ast=(harness/"ast.rs").read_text()
        values=(harness/"values.rs").read_text()
        engine=(harness/"engine/guard.rs").read_text()
        domain=CRATES/"unleash-domain/src/workflow_guard.rs"
        # Compile the original Guard variants, evaluator, ProjectionPath parser and
        # replay reader. Only the unused Display derive and unrelated member types
        # are adapted. No workflow engine, store or socket is started here.
        source="""
use std::collections::BTreeMap;
use serde_json::{json,Value};
mod values{
 use std::str::FromStr;
 #[derive(Debug,Clone,PartialEq,Eq)]
 pub enum ValueError {ProjectionPath,IntegerRange}
 #[derive(Debug,Clone,PartialEq,Eq)]
 pub enum Scalar { Bool(bool),Integer(SafeInteger),Text(String),Null }
 #[derive(Debug,Clone,Copy,PartialEq,Eq,PartialOrd,Ord)]
 pub struct SafeInteger(i64);
 """+part(values,"pub const MAX_SAFE_INTEGER:","/// Échec de validation")+"""
 """+part(values,"impl TryFrom<i64> for SafeInteger", "/// Scalaire admis")+"""
 """+values[values.index("/// Racine d'un chemin"):].replace(", Deserialize","").replace('#[serde(try_from = "String")]','')+"""
}
mod ast{
 use crate::values::{ProjectionPath,Scalar,SafeInteger};
 use serde::Deserialize;
 """+part(ast,"/// Opérateurs fermés", "impl Guard {")+"""
}
mod current{
 """+engine[engine.index("use serde_json::Value;"):].replace("use thiserror::Error;","").replace("Debug, Error, Eq","Debug, Eq").replace('#[error("type incompatible pour la comparaison {operator:?} à {path:?}")]','')+"""
}
use current::{ProjectionRead,GuardTruth,evaluate_guard};
use values::{ProjectionPath,Root};
use ast::Guard;
"""+f'#[path="{domain}"] mod restarted;'+"""
struct Projection{
  pinned_inputs_value:Option<Value>,admitted_facts_value:Option<Value>,
  top_items:Vec<Value>,top_items_value:Value,has_automation_rows:bool,
  results:BTreeMap<String,Value>,item_scopes:BTreeMap<String,Value>
}
impl Projection{
"""+part(replay,"    fn read_projection<'p>","    fn execute_node(")+"""
}
"""+part(replay,"fn resolve_json_pointer<'a>","fn validate_target_observation(")+"""
fn main(){
 let args:Vec<_>=std::env::args().collect();
 let inputs:Value=serde_json::from_str(&args[1]).unwrap();
 let facts:Value=serde_json::from_str(&args[2]).unwrap();
 let p=Projection{
   pinned_inputs_value:Some(inputs.clone()),admitted_facts_value:Some(facts.clone()),
   top_items:vec![],top_items_value:json!([]),has_automation_rows:false,
   results:BTreeMap::new(),item_scopes:BTreeMap::new()
 };
 let predicate=Guard::Any{terms:vec![
   Guard::Exists{path:args[3].parse().unwrap()},
   Guard::Eq{path:"/facts/approved".parse().unwrap(),value:values::Scalar::Bool(true)}
 ]};
 let def=json!({"op":"any","terms":[{"op":"exists","path":args[3]},{"op":"eq","path":"/facts/approved","value":true}]});
 let ordinary=evaluate_guard(&predicate,&|path|p.read_projection(path)).unwrap();
 let restored=restarted::evaluate_workflow_guard_json(
   &def,inputs.as_object(),facts.as_object(),Some(&serde_json::Map::new()),Some(&[])
 ).unwrap();
 println!("{ordinary:?} {restored:?}");
}
"""
        deps_env = os.environ.get("M338_DEPS")
        if deps_env:
            deps = Path(deps_env)
        elif os.environ.get("CARGO_TARGET_DIR"):
            deps = Path(os.environ["CARGO_TARGET_DIR"]) / "debug/deps"
        else:
            deps = CRATES.parent / "target/debug/deps"
        tmp=tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        src=Path(tmp.name)/"replay.rs"
        src.write_text(source)
        cls.bin=src.with_suffix("")
        args=[os.environ.get("RUSTC","rustc"),"--edition=2024","-Adead_code","-L",f"dependency={deps}"]
        for key in ["serde","serde_json"]:
            args+=["--extern",f"{key}={next(deps.glob('lib'+key+'-*.rlib'))}"]
        subprocess.run(args + [str(src),"-o",str(cls.bin)],check=True)

    def verify(self,inputs,facts,field,expected):
        seen=subprocess.check_output([self.bin,inputs,facts,field],text=True).split()
        self.assertEqual(seen,[expected,expected])

    def test_control_explicit_empty_rows_are_present(self):
        self.verify('{"rows":[]}','{"approved":false}','/input/rows','True')

    def test_control_missing_non_row_field(self):
        self.verify('{}','{"approved":false}','/input/other','False')

    def test_control_empty_rows_have_no_first_item(self):
        self.verify('{}','{"approved":false}','/input/rows/0','False')

    def test_control_positive_fact_survives_reload(self):
        self.verify('{}','{"approved":true}','/input/rows','True')

    def test_missing_fact_remains_undetermined_until_decision(self):
        self.verify('{}','{}','/input/rows','Unknown')

    def test_negative_fact_must_not_satisfy_absent_rows(self):
        self.verify('{}','{"approved":false}','/input/rows','False')


if __name__=="__main__":
    unittest.main()

"""Offline transcript-to-projection tests for two ordinary text-only model adapters."""
from pathlib import Path
import tempfile
import os
import json
import subprocess
import unittest

ROUTER = Path(__file__).resolve().parents[1]
SRC = ROUTER / "src"


def block(source, left, right):
    begin = source.index(left)
    return source[begin:source.index(right, begin)]


def fixture(dialect, case):
    stem = "openai-responses-2026-11-18" if dialect == "openai" else "anthropic-messages-2026-11-18"
    if dialect == "anthropic" and case in ("truncated", "refusal"):
        stem = "anthropic-messages-2026-11-30"
    return (ROUTER / "fixtures" / f"{stem}-{case}.sse").read_text()


def parse_stream(text):
    return [json.loads(row[6:]) for row in text.splitlines() if row.startswith("data: ")]


def encode_stream(rows):
    return "".join(f'event: {row["type"]}\ndata: {json.dumps(row,ensure_ascii=False)}\n\n' for row in rows)


class Router(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        base=(SRC/"lib.rs").read_text()
        # The framing code and text reducer come from the same commit as the
        # two modules. Omit only the display derive. Panic on every tool port:
        # a test cannot accidentally succeed by executing a simulated tool.
        core=block(base, "const MAX_CHUNK:", "#[cfg(test)]")
        core="\n".join(line for line in core.splitlines() if not line.strip().startswith("#[error("))
        core=core.replace("Debug, Error, PartialEq", "Debug, PartialEq")
        prelude="""
use std::collections::BTreeMap;
use serde::Deserialize;
use serde_json::Value;
use std::io::Read;
mod jsonschema {
    use serde_json::Value;
    #[derive(Debug)] pub struct Validator;
    impl Validator{pub fn is_valid(&self,_:&Value)->bool {panic!("unexpected tool port")}}
    pub fn validator_for(_:&Value)->Result<Validator,()>{panic!("unexpected tool schema")}
}
mod unleash_protocol {
    pub fn parse_json_value_strict(_:&str)->Result<serde_json::Value,()>{panic!("unexpected tool payload")}
}
"""
        projections=''
        for name,filename,end in [('openai','transport','impl ModelExecutor {'),('anthropic','anthropic_transport','impl MessagesExecutor {')]:
            source=(SRC/(filename+'.rs')).read_text()
            projections+=f'#[path="{SRC}/{name}.rs"] mod {name};\n'
            projections+=f'mod {name}_out{{use crate::{name}::*;use serde_json::{{json,Value}};\n'
            projections+=block(source,"pub(crate) fn output_value(",end)+'\n}\n'
        run="""
fn main(){
    let args:Vec<_>=std::env::args().collect();
    let mut bytes=Vec::new();
    std::io::stdin().read_to_end(&mut bytes).unwrap();
    let chunk=args[2].parse::<usize>().unwrap();
    macro_rules! invoke {
        ($adapter:expr, $project:expr) => {{
            let mut s=$adapter;
            let mut failed=false;
            for part in bytes.chunks(chunk){
                if s.push(part).is_err(){failed=true;break;}
            }
            if failed {
                assert!(s.finish().is_err());
                println!("null");
            } else if let Ok(Some(out))=s.finish(){
                assert!(s.finish().unwrap().is_none());
                println!("{}", $project(&out));
            } else {println!("null");}
        }}
    }
    if args[1]=="openai"{
        invoke!(openai::OpenAiStream::new(BTreeMap::new()).unwrap(),openai_out::output_value);
    }else{
        invoke!(anthropic::AnthropicStream::new(BTreeMap::new()).unwrap(),anthropic_out::output_value);
    }
}
"""
        cls.tmp=tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        dir=Path(os.environ.get('M338_PROFILE_DIR',cls.tmp.name))
        src=dir/'streams.rs'
        src.write_text(prelude+core+'\n'+projections+'\n'+run)
        cls.binary=src.with_suffix('')
        deps_env = os.environ.get("M338_DEPS")
        if deps_env:
            deps = Path(deps_env)
        elif os.environ.get("CARGO_TARGET_DIR"):
            deps = Path(os.environ["CARGO_TARGET_DIR"]) / "debug/deps"
        else:
            deps = ROUTER.parents[1] / "target/debug/deps"
        args=[os.environ.get('RUSTC','rustc'),'--edition=2024','-Adead_code','-L',f'dependency={deps}']
        if 'M338_PROFILE_DIR' in os.environ:
            args+=['-C','instrument-coverage','-Zcoverage-options=branch']
        for name in ['serde','serde_json']:
            args+=['--extern',f'{name}={next(deps.glob("lib"+name+"-*.rlib"))}']
        subprocess.run(args+[str(src),'-o',str(cls.binary)],check=True)

    def decode(self,kind,text,chunk=1_048_576):
        return json.loads(subprocess.check_output([self.binary,kind,str(chunk)],input=text.encode()))

    def test_control_every_framing_style_and_partial_utf8(self):
        for kind in ['openai','anthropic']:
            data=fixture(kind,'text')
            for newline in ['\n','\r','\r\n']:
                for chunk in [1,2,7,127,len(data)+200]:
                    got=self.decode(kind,'\ufeff'+data.replace('\n',newline),chunk)
                    self.assertEqual(got['kind'],'complete')
                    self.assertEqual(got['text'],'Héllo')
                    self.assertEqual(got['tools'],[])

    def test_control_finite_exits_are_distinct(self):
        for kind,ending,target in [('openai','refusal','refusal'),('openai','incomplete','truncated'),
                                   ('anthropic','refusal','refusal'),('anthropic','truncated','truncated')]:
            with self.subTest(kind=kind,ending=ending):
                self.assertEqual(self.decode(kind,fixture(kind,ending),11)['kind'],target)

    def test_control_transport_truncation_at_each_event(self):
        for kind in ['openai','anthropic']:
            rows=parse_stream(fixture(kind,'text'))
            for stop in range(len(rows)):
                self.assertIsNone(self.decode(kind,encode_stream(rows[:stop]),3),(kind,stop))
            self.assertIsNone(self.decode(kind,fixture(kind,'text')+'data: {',7))

    def test_control_object_identity_and_order(self):
        rows=parse_stream(fixture('openai','text'))
        for position in range(len(rows)):
            bad=json.loads(json.dumps(rows))
            bad[position]['sequence_number']+=1
            self.assertIsNone(self.decode('openai',encode_stream(bad)),position)
        for key,value in [('id','other'),('object','different'),('model','changed'),('status','in_progress')]:
            bad=json.loads(json.dumps(rows))
            bad[-1]['response'][key]=value
            self.assertIsNone(self.decode('openai',encode_stream(bad)),key)
        for position in (3,4,5,6,7):
            for key,value in [('item_id','other'),('output_index',1),('content_index',2)]:
                bad=json.loads(json.dumps(rows))
                bad[position][key]=value
                self.assertIsNone(self.decode('openai',encode_stream(bad)),(position,key))

    def test_control_closed_block_and_cumulative_usage(self):
        data=parse_stream(fixture('anthropic','text'))
        decreasing=json.loads(json.dumps(data))
        decreasing[-2]['usage']['output_tokens']=0
        self.assertIsNone(self.decode('anthropic',encode_stream(decreasing)))
        for position in (1,3,4,5):
            out_of_order=json.loads(json.dumps(data))
            out_of_order[position]['index']=1
            self.assertIsNone(self.decode('anthropic',encode_stream(out_of_order)),position)
        for position in (0,1,5,7):
            duplicate=data[:position]+[data[position]]+data[position:]
            self.assertIsNone(self.decode('anthropic',encode_stream(duplicate)),position)

    def test_openai_usage_not_smaller_than_its_components(self):
        data=parse_stream(fixture('openai','text'))
        data[-1]['response']['usage']['total_tokens']=0
        out=self.decode('openai',encode_stream(data))
        if out is not None:
            usage=out['usage']
            self.assertGreaterEqual(usage['total'],usage['input']+usage['output'])

    def test_openai_details_are_subsets_not_additional_counters(self):
        data=parse_stream(fixture('openai','text'))
        data[-1]['response']['usage']['input_tokens_details']['cached_tokens']=1
        data[-1]['response']['usage']['output_tokens_details']['reasoning_tokens']=3
        out=self.decode('openai',encode_stream(data))
        if out is not None:
            u=out['usage']
            self.assertTrue(u['cache']<=u['input'] and u['reasoning']<=u['output'],u)

    def test_empty_openai_response_is_not_a_usable_completion(self):
        events=parse_stream(fixture('openai','text'))
        final=events[-1]
        final['sequence_number']=2
        final['response']['output']=[]
        result=self.decode('openai',encode_stream(events[:2]+[final]))
        if result is not None:
            self.assertFalse(result['kind']=='complete' and not result['text'].strip() and not result['tools'],result)

    def test_empty_anthropic_turn_is_not_a_usable_completion(self):
        events=parse_stream(fixture('anthropic','text'))
        result=self.decode('anthropic',encode_stream(events[:1]+events[-2:]))
        if result is not None:
            self.assertFalse(result['kind']=='complete' and not result['text'].strip() and not result['tools'],result)


if __name__=="__main__":
    unittest.main()

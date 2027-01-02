import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

// M338 C. Execute unmodified, single-column CHECK expressions at their domain
// boundaries in a temporary in-memory table. Never execute the enclosing file.
// A changed source position requires reconciling the inventory before replay.
const dialect = "sqlite"
const selected = {"crates/unleash-store/src/schema.sql":[[9,30],[22,31],[32,38],[35,35],[36,28],[37,25],[38,38],[40,31],[48,219],[50,72],[50,117],[52,67],[52,112],[60,25],[61,31],[67,28],[68,25],[69,41],[78,41],[89,28],[92,32],[93,45],[107,32],[118,35],[119,32],[129,35],[131,32],[148,25],[155,51],[157,31],[167,35],[168,37],[169,38],[172,25],[173,31],[179,23],[198,30],[201,25],[219,38],[227,30],[230,35],[231,35],[232,38],[233,31],[241,38],[242,28],[243,25],[254,38],[255,38],[256,40],[257,33],[258,31],[262,31],[272,30],[274,26],[275,29],[276,25],[278,35],[292,25],[293,34],[307,44],[309,37],[314,35],[315,32],[317,35],[321,37],[322,24],[323,31],[334,40],[335,39],[336,37],[338,25],[339,31],[354,36],[358,27],[365,29],[385,40],[400,37],[407,37],[428,41],[429,36],[431,37],[438,33],[440,31],[443,34],[456,24],[463,37],[465,32],[484,148],[492,33],[493,33],[494,34],[495,25],[497,31],[505,30],[508,44],[509,37],[510,25],[512,31],[520,30],[522,44],[524,55],[525,57],[526,59],[529,51],[535,41],[546,41],[547,31],[568,30],[570,35],[571,28],[573,25],[591,25],[592,22],[593,26],[594,31],[608,25],[609,31],[619,37],[620,39],[621,25],[622,31],[629,30],[632,37],[635,25],[636,31],[644,33],[645,30],[657,61],[667,30],[673,31],[682,31],[693,40],[697,25],[705,28],[707,31],[711,25],[720,40],[722,34],[724,25],[727,94],[735,25],[743,25],[744,49],[753,44],[759,34],[771,17],[772,18],[776,32],[779,25],[788,39],[790,41],[797,39],[798,31],[799,27],[800,40],[801,30],[815,35],[827,27],[833,35],[835,22],[879,32],[882,22],[886,47],[887,44],[914,25],[918,35],[919,28],[920,31],[927,28],[930,31],[931,56],[935,30],[936,38],[941,30],[942,35],[981,36],[982,25],[994,31],[996,31],[1018,31],[1024,30],[1025,30],[1029,31],[1040,30],[1041,37],[1043,37],[1057,38],[1059,35],[1060,28],[1063,25],[1066,31],[1074,33],[1085,35],[1086,28],[1088,29],[1089,41],[1091,25],[1103,28],[1104,25],[1106,31],[1131,25],[1134,31],[1148,46],[1149,48],[1150,43],[1151,46],[1154,57],[1169,26],[1171,68],[1172,52],[1174,41],[1180,30],[1182,53],[1187,41],[1195,32],[1207,31],[1208,25],[1213,30],[1215,41],[1241,31],[1251,35],[1252,25],[1253,31],[1275,26],[1277,64],[1279,41],[1292,37],[1294,31],[1311,22],[1312,28],[1330,32],[1335,30],[1336,22],[1337,28],[1376,32],[1381,39],[1384,22],[1385,28],[1388,15],[1424,32],[1431,22],[1432,28],[1466,32],[1474,22],[1475,28],[1515,27],[1516,27],[1518,32],[1519,38],[1520,25],[1521,47],[1527,25],[1528,26],[1534,28],[1541,28],[1544,28],[1556,31],[1563,30],[1572,49],[1578,25],[1579,31],[1582,5],[1598,25],[1600,31],[1606,29],[1624,34],[1626,28],[1634,37],[1635,50],[1646,41],[1673,25],[1676,31],[1685,28],[1702,31],[1705,33],[1706,31],[1708,38],[1709,31],[1712,25],[1722,41],[1723,25],[1724,31],[1738,25],[1740,31],[1749,24],[1753,25],[1754,31],[1763,33],[1764,34],[1767,42],[1774,25],[1775,31],[1783,33],[1784,34],[1787,25],[1794,31],[1802,33],[1812,32],[1825,39],[1826,33],[1834,31],[1837,30],[1839,31],[1840,35],[1842,25],[1843,31],[1855,38],[1856,25],[1859,31],[1869,32],[1873,25],[1874,31],[1884,28],[1887,46],[1888,49],[1907,35],[1910,25],[1911,49],[1944,33],[1949,25],[1950,40],[1964,37],[1967,37],[1968,45],[1969,26],[1983,37],[1987,26],[1998,37],[2025,32],[2026,43],[2031,33],[2043,41],[2045,27],[2046,30],[2049,34],[2051,25],[2052,32],[2057,31],[2071,31],[2073,25],[2078,31],[2087,35],[2089,25],[2090,38],[2091,39],[2097,31],[2108,31],[2116,25],[2117,31],[2126,37],[2131,35],[2132,32],[2133,35],[2136,53],[2137,59],[2138,25],[2141,31],[2155,30],[2156,38],[2157,39],[2161,19],[2164,25],[2165,31]]}
const root = process.env.M338_SOURCE_ROOT || process.cwd()
const pg = dialect === 'postgres'
let db
if (pg) {
  const {PGlite} = createRequire(resolve(process.env.M338_PGLITE_ROOT, 'package.json'))('@electric-sql/pglite')
  db = new PGlite()
} else {
  const {DatabaseSync} = await import('node:sqlite')
  db = new DatabaseSync(':memory:')
}
test.after(async () => { await db.close() })
const IDENT = /^[A-Za-z_][A-Za-z_0-9]*$/
function expression(text) {
  const found = /^CHECK\s*\(/i.exec(text)
  assert.ok(found, 'Rebuild source coordinates of CHECK')
  let depth = 1, i = found[0].length, quote = false
  for (; i < text.length && i < found[0].length+2048; i++) {
    if (text[i] === "'") quote = !quote
    if (quote) continue
    if (text[i] === '(') depth++
    if (text[i] === ')' && --depth === 0) break
  }
  assert.equal(depth,0)
  return text.slice(found[0].length, i).trim()
}
const relations = {'>':(a,b)=>a>b,'<':(a,b)=>a<b,'>=':(a,b)=>a>=b,'<=':(a,b)=>a<=b,'=':(a,b)=>a===b,'<>':(a,b)=>a!==b,'!=':(a,b)=>a!==b}
function domain(raw) {
  // A deliberately closed grammar. No subqueries, variables, extensions,
  // user functions, date expressions, comments or concatenation.
  if (!/^[\w\s.,<>=!'():-]+$/.test(raw) || /--/.test(raw)) return
  const optional=/^([A-Za-z_]\w*)\s+IS\s+(NOT\s+)?NULL\s+(OR|AND)\s+(.+)$/is.exec(raw)
  if (optional && Boolean(optional[2]) !== (optional[3].toUpperCase()==='AND')) return
  const body=optional ? optional[4] : raw
  const arm=/^([A-Za-z_]\w*)\s+IN\s*\(\s*((?:'[-. A-Za-z_0-9]+'|-?\d+)(?:\s*,\s*(?:'[-. A-Za-z_0-9]+'|-?\d+))*)\s*\)$/i.exec(body)
  const choices=[]
  let col, type
  if (arm) {
    col=arm[1]
    const literals=arm[2].split(',').map(x=>x.trim())
    const asText=literals.every(s=>s.startsWith("'"))
    if(!asText && literals.some(s=>s.startsWith("'")))return
    const values=literals.map(s=>asText?s.slice(1,-1):Number(s))
    if(!asText && values.some(n=>!Number.isSafeInteger(n)))return
    const missing = asText?'__codex_m338_outside__':Math.min(...values)-1
    if(values.includes(missing))return
    type=asText?'TEXT':'BIGINT'
    for(const v of values)choices.push([v,true])
    choices.push([missing,false])
  } else {
    const rel=/^(.+?)\s*(?:([<>!]=|<>|[<>=])\s*(-?\d+)|\s+BETWEEN\s+(-?\d+)\s+AND\s+(-?\d+))$/is.exec(body)
    if(!rel)return
    const lhs=rel[1].trim()
    const length=/^(length|char_length|octet_length)\(\s*(?:(?:btrim|trim)\(\s*([A-Za-z_]\w*)\s*\)|([A-Za-z_]\w*))\s*\)$/i.exec(lhs)
    if(!length && !IDENT.test(lhs))return
    col=length?(length[2]||length[3]):lhs
    type=length?'TEXT':'BIGINT'
    const bounds=rel[2]?[Number(rel[3])]:[Number(rel[4]),Number(rel[5])]
    if(bounds.some(n=>!Number.isSafeInteger(n)||Math.abs(n)>=Number.MAX_SAFE_INTEGER-1||length&&Math.abs(n)>65536))return
    const allowed=n=> rel[2]?relations[rel[2]](n,bounds[0]):n>=bounds[0]&&n<=bounds[1]
    for(const n of new Set([0,...bounds.flatMap(v=>[v-1,v,v+1])])) {
      if(length && n<0)continue
      choices.push([length?'a'.repeat(n):n,allowed(n)])
    }
    if(length) {
      const byBytes=length[1].toLowerCase()==='octet_length'
      for(const token of ['é','éç','a😀','a ','  ']) {
        const used=length[2]?token.trim():token
        const n=byBytes?Buffer.byteLength(used):Array.from(used).length
        choices.push([token,allowed(n)])
      }
    }
  }
  if(optional && optional[1]!==col)return
  if(!IDENT.test(col)||/digest|credential|secret|auth|algorithm|sha\d|password|cipher|signature|jwt|permit|scope_role|privilege|fingerprint/i.test(col))return
  choices.push([null,!(optional&&optional[2])])
  if(!choices.some(([,ok])=>!ok)||!choices.some(([v,ok])=>v!==null&&ok))return
  return {col,type,choices}
}
async function exec(sql) {
  if(pg)await db.exec(sql)
  else db.exec(sql)
}
async function check(raw,anchor) {
  const spec=domain(raw)
  assert.ok(spec, 'Unsupported CHECK at '+anchor)
  const {col,type,choices}=spec
  await exec('CREATE TEMP TABLE m338_check('+col+' '+type+' CHECK ('+raw+'))')
  let yes=0,no=0
  try {
    for(const [v,want] of choices) {
      let admitted=true
      try {
        if(pg)await db.query('INSERT INTO m338_check VALUES ($1)',[v])
        else db.prepare('INSERT INTO m338_check VALUES (?)').run(v)
      } catch(e) {
        if(pg?e.code!=='23514':!(e.errcode===275||e.message.startsWith('CHECK constraint failed')))throw e
        admitted=false
      }
      assert.equal(admitted,want,anchor+' value '+(typeof v==='string'?'length '+v.length:String(v)))
      if(admitted)yes++;else no++
    }
    assert.ok(yes>0&&no>0)
    return [yes,no]
  } finally {await exec('DROP TABLE m338_check')}
}
for(const [file,points] of Object.entries(selected)) {
  test('SQL domain boundaries '+file,async()=>{
    const lines=readFileSync(resolve(root,file)).toString().split('\n')
    let observed=[]
    for(const [line,col] of points) {
      const prefix=Buffer.from(lines[line-1]).subarray(col-1).toString()
      const text=prefix+'\n'+lines.slice(line,line+8).join('\n')
      const raw=expression(text)
      observed.push([line,col,...await check(raw,file+':'+line+':'+col)])
    }
    assert.equal(observed.length,points.length)
    console.log('M338_SQL_OBS '+JSON.stringify([file,observed]))
  })
}

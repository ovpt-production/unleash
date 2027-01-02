import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
const load = name => readFileSync(new URL('../apps/gui-renderer/src/'+name,import.meta.url),'utf8')
const view = load('spaces/OverviewSpace.tsx')
const en = JSON.parse(load('i18n/locales/en.json'))
const t = key => en[key]
test('English cards have English mission status',()=>{
  const text = view.match(/const stats = displayedOverview[\s\S]*?: \[\];/)[0]
  const stats=new Function('displayedOverview','t',stripTypeScriptTypes(text)+';return stats')({activeMissionsCount:7},t)
  const mission=stats.find(card=>card.kind==='mission')
  assert.equal(mission.value,7)
  assert.match(mission.label,/active missions/i)
})
test('English alerts heading uses the same language as the region',()=>{
  const doc=load('spaces/OverviewSignals.tsx')
  const [_,heading]=doc.match(/alertes_systeme_et_metier_[^]*?<h3>(.*?)<\/h3>/)
  const label=heading.startsWith('{')?new Function('t','return '+heading.slice(1,-1))(t):heading
  assert.match(label,/^alerts$/i)
})
test('Read-only onboarding cannot require a project creation the user cannot perform',()=>{
  const expr=view.match(/\{(hasProjects \? [^{}]+?overview\.firstProjectStep"\))\}/)[1]
  const copy=new Function('hasProjects','readOnlySession','t','return '+expr)
  const disabled=view.match(/isDisabled=\{([^}]+)\}[^<]{0,600}data-testid="overview-btn-step1-cta-create"/)[1]
  const isDisabled=new Function('readOnlySession','return '+disabled)
  assert.equal(isDisabled(true),true)
  assert.doesNotMatch(copy(false,true,t),/^create your first project/i)
})

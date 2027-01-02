// M338 — local UI contract on the built application. No service is contacted.
// From the repository root, set M338_DIST to the Vite output and run node --test on this file.
// M338_PLAYWRIGHT and M338_CHROMIUM optionally point to the installed Playwright module and browser.
import assert from 'node:assert/strict';
import test, {before,after} from 'node:test';
import {createRequire} from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.M338_PLAYWRIGHT||'playwright');
const dist=path.resolve(process.env.M338_DIST || 'apps/gui-renderer/dist');
const entry='index.html', endpoint='/api/v1/auth/status', first='/overview?lang=LOCALE';
const retry='app-btn-retry', app='Unleash';
let browser;
before(async()=>{
  assert.ok(fs.existsSync(path.join(dist,entry)), 'Build the UI first');
  browser=await chromium.launch({executablePath:process.env.M338_CHROMIUM||undefined,
    headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
});
after(async()=>{ await browser?.close() });
async function withOutage(lang,width,fn){
 const host=app.toLowerCase()+'.invalid';
 const ctx=await browser.newContext({locale:lang,offline:true,serviceWorkers:'block',
   reducedMotion:'reduce',viewport:{width,height:width===390?844:920},colorScheme:width===390?'light':'dark'});
 let calls=0;
 try{
  await ctx.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.hostname!==host)return route.abort();
   const asset=path.resolve(dist,'.'+decodeURIComponent(u.pathname));
   if(asset.startsWith(dist+'/')&&fs.existsSync(asset)&&fs.statSync(asset).isFile())return route.fulfill({path:asset});
   if(req.resourceType()==='document')return route.fulfill({path:path.join(dist,entry)});
   if(u.pathname===endpoint){
    ++calls;
    await new Promise(resolve=>setTimeout(resolve,120));
    return route.fulfill({status:503,contentType:'application/problem+json',json:{status:503,title:'Service unavailable',detail:'M338_SYNTHETIC_503'}});
   }
   if(u.pathname.includes('version'))return route.fulfill({json:{version:'26.12.29'}});
   return route.fulfill({status:503,json:{status:503}});
  });
  const page=await ctx.newPage();page.setDefaultTimeout(7500);
  const cta=retry?page.getByTestId(retry):page.locator('button').filter({hasText:/Réessayer|Retry|Try again/i}).first();
  const start='https://'+host+first.replace('LOCALE',lang);
  await page.goto(start,{waitUntil:'domcontentloaded'});
  await cta.waitFor({state:'visible'});
  assert.equal(await page.locator('html').getAttribute('lang'),lang);
  assert.equal(calls,1);
  assert.equal(await page.getByText('M338_SYNTHETIC_503',{exact:false}).count(),0);
  const repeated=async()=>{
   let settled=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.status()===503);
   await cta.focus();assert.equal(await cta.evaluate(e=>document.activeElement===e),true);
   await page.keyboard.press('Enter');await settled;
   await cta.waitFor({state:'visible'});await page.waitForTimeout(140);
   assert.equal(calls,2);
   assert.equal(await cta.isEnabled(),true);
   assert.equal(new URL(page.url()).pathname,new URL(start).pathname);
  };
  const capture=async name=>{
   if(process.env.M338_SHOTS&&width===390&&lang==='fr')
    await page.screenshot({path:path.join(process.env.M338_SHOTS,app+'-'+name+'.png')});
  };
  await fn({page,cta,repeated,capture,count:()=>calls});
 }finally{await ctx.close()}
}
for(const [lang,width] of [['fr',390],['en',1280],['fr',1440]]){
 test('Retry still works with a fresh focus and survives reload · '+lang+' '+width,()=>withOutage(lang,width,async({page,cta,repeated,count})=>{
  await repeated();
  await cta.focus();
  await page.keyboard.press('Enter');
  await cta.waitFor({state:'visible'});await page.waitForTimeout(230);
  assert.equal(count(),3);
  await page.reload({waitUntil:'domcontentloaded'});await cta.waitFor({state:'visible'});
  assert.equal(count(),4);
  assert.equal(await page.locator('html').getAttribute('lang'),lang);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
 }));
 test('Keyboard user can retry a second time without reacquiring the button · '+lang+' '+width,()=>withOutage(lang,width,async({page,cta,repeated,count,capture})=>{
  await repeated();
  const focused=await cta.evaluate(e=>document.activeElement===e);
  await capture('retry');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(350);
  console.log('focus='+focused+' calls='+count()+' expected=3');
  assert.deepEqual([focused,count()],[true,3]);
 }));
}

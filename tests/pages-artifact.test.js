'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {PUBLIC_FILES,buildPages,verifyPagesSource}=require('../scripts/build-pages.cjs');
const {manual,event}=require('./helpers/crypto-hybrid.cjs');
const ROOT=path.resolve(__dirname,'..');
const macro=require('../js/calendar-model.js');
async function list(dir,prefix=''){
 const files=[];for(const entry of await fs.readdir(dir,{withFileTypes:true})){
  const name=prefix+entry.name;if(entry.isDirectory())files.push(...await list(path.join(dir,entry.name),name+'/'));else files.push(name);
 }return files.sort();
}
async function setup(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pages-artifact-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
async function fixture(t){
 const dir=await setup(t),root=path.join(dir,'source');
 for(const file of PUBLIC_FILES){const to=path.join(root,file);await fs.mkdir(path.dirname(to),{recursive:true});await fs.copyFile(path.join(ROOT,file),to);}
 return {root,outputPath:path.join(dir,'site')};
}
test('actual Pages artifact contains dashboard dependencies and only manual crypto data',async t=>{
 const dir=await setup(t),outputPath=path.join(dir,'site');await buildPages({outputPath});
 const files=await list(outputPath),html=await fs.readFile(path.join(outputPath,'index.html'),'utf8');
 for(const match of html.matchAll(/(?:src|href)="((?:js|css)\/[^"?#]+)"/g))assert.ok(files.includes(match[1]),'Missing dashboard dependency '+match[1]);
 for(const file of ['data/macro-calendar.json','data/crypto-manual.json'])assert.ok(files.includes(file),file);
 assert.equal(files.length,15);
 assert.ok(files.every(f=>f!=='data/crypto-auto.json'&&!f.startsWith('data/crypto-licenses/')));
 assert.ok(files.every(f=>!/^(?:docs|scripts|tests|\.github)\//.test(f)&&f!=='data/crypto-calendar.json'));
 for(const file of files.filter(file=>file!=='data/macro-calendar.json'))
  assert.deepEqual(await fs.readFile(path.join(outputPath,file)),await fs.readFile(path.join(ROOT,file)),'Changed public bytes: '+file);
 macro.parseOfficialSnapshot(JSON.parse(await fs.readFile(path.join(outputPath,'data/macro-calendar.json'),'utf8')),Date.now());
});
test('Pages serves the validated unavailable state after total source unavailability and publishes the rest of the site',async t=>{
 const opts=await fixture(t);
 const macroPath=path.join(opts.root,'data/macro-calendar.json');
 const valid=JSON.stringify(macro.unavailableSnapshot(Date.now()));
 await fs.writeFile(macroPath,valid);
 await buildPages(opts);
 const raw=await fs.readFile(path.join(opts.outputPath,'data/macro-calendar.json'),'utf8');
 const result=macro.parseOfficialSnapshot(JSON.parse(raw),Date.now());
 assert.equal(result.events.length,0);
 assert.ok(Object.entries(result.sources).every(([id,s])=>s.status===(id==='BLS'?'disabled':'unavailable')));
 assert.equal(await fs.readFile(macroPath,'utf8'),valid);
 for(const file of ['index.html','data/crypto-manual.json','js/app.js'])
  assert.deepEqual(await fs.readFile(path.join(opts.outputPath,file)),await fs.readFile(path.join(opts.root,file)));
});
test('Pages rejects an invalid macro snapshot before creating an artifact',async t=>{
 const opts=await fixture(t);
 const macroPath=path.join(opts.root,'data/macro-calendar.json');
 await fs.writeFile(macroPath,'not JSON, private internal response');
 await assert.rejects(buildPages(opts),SyntaxError);
 await assert.rejects(fs.stat(opts.outputPath),{code:'ENOENT'});
 await fs.writeFile(macroPath,JSON.stringify({...macro.unavailableSnapshot(Date.now()),sources:{}}));
 await assert.rejects(buildPages(opts),/Invalid.*snapshot/);
 await assert.rejects(fs.stat(opts.outputPath),{code:'ENOENT'});
});
test('Pages keeps the original age and coverage of previously validated stale macro records',async t=>{
 const opts=await fixture(t),now=Date.parse('2026-11-28T12:00:00Z'),prior=now-60_000;
 const priorIso=new Date(prior).toISOString();
 // Keep clock-pinned macro coverage independent of the live crypto dataset.
 await fs.writeFile(path.join(opts.root,'data/crypto-manual.json'),JSON.stringify(manual()));
 const initial=macro.initialOfficialSources();
 initial.Eurostat={status:'stale',coverage:'complete',lastSuccessAt:priorIso,checkedAt:priorIso};
 const event=macro.officialEvent('Eurostat',{type:'hicp',name:'HICP',date:'2026-12-10'});
 await fs.writeFile(path.join(opts.root,'data/macro-calendar.json'),
  JSON.stringify(macro.buildOfficialSnapshot([event],initial,prior)));
 await buildPages({...opts,now});
 const result=macro.parseOfficialSnapshot(JSON.parse(await fs.readFile(path.join(opts.outputPath,'data/macro-calendar.json'),'utf8')),now);
 assert.deepEqual(result.events,[event]);
 assert.equal(result.sources.Eurostat.status,'stale');
 assert.equal(result.sources.Eurostat.lastSuccessAt,priorIso);
});
test('new audit files in public-looking directories never leak into the allowlisted artifact',async t=>{
 const opts=await fixture(t);
 const forbidden=['data/crypto-calendar.json','data/private-audit.json','js/local-test.js','css/local-test.css','docs/audit.md','tests/local.test.js','scripts/private.cjs'];
 for(const file of forbidden){await fs.mkdir(path.dirname(path.join(opts.root,file)),{recursive:true});await fs.writeFile(path.join(opts.root,file),'private fixture');}
 await buildPages(opts);const files=await list(opts.outputPath);
 for(const file of forbidden){assert.ok(!files.includes(file),file);assert.equal(await fs.readFile(path.join(opts.root,file),'utf8'),'private fixture');}
});
test('packaging refuses invalid/conflicting datasets before creating an artifact',async t=>{
 const opts=await fixture(t),m=manual([event({origin:'manual'}),event({origin:'manual',id:'correction',overridesId:'eth-pm:9001',status:'cancelled'})]);
 await fs.writeFile(path.join(opts.root,'data/crypto-manual.json'),JSON.stringify(m));
 await assert.rejects(buildPages({...opts,now:Date.now()}),/Sprzeczne korekty/);await assert.rejects(fs.stat(opts.outputPath),{code:'ENOENT'});
 await fs.writeFile(path.join(opts.root,'data/crypto-manual.json'),'not JSON');await assert.rejects(buildPages(opts));
});
test('packaging preserves previous artifacts and fails when manual data is absent',async t=>{
 const opts=await fixture(t);await fs.mkdir(opts.outputPath);await fs.writeFile(path.join(opts.outputPath,'old-audit.txt'),'preserve');
 await assert.rejects(buildPages(opts),/must be empty/);assert.equal(await fs.readFile(path.join(opts.outputPath,'old-audit.txt'),'utf8'),'preserve');
 await fs.unlink(path.join(opts.root,'data/crypto-manual.json'));
 await assert.rejects(buildPages({...opts,outputPath:opts.outputPath+'-new'}),{code:'ENOENT'});
});
test('corrupt archived automatic data and missing licenses cannot block manual publication',async t=>{
 const opts=await fixture(t),manualData=manual([event({origin:'manual'})]);
 await fs.writeFile(path.join(opts.root,'data/crypto-manual.json'),JSON.stringify(manualData));
 await fs.writeFile(path.join(opts.root,'data/crypto-auto.json'),'broken archived JSON');
 await buildPages(opts);
 assert.deepEqual(JSON.parse(await fs.readFile(path.join(opts.outputPath,'data/crypto-manual.json'),'utf8')),manualData);
 await assert.rejects(fs.stat(path.join(opts.outputPath,'data/crypto-auto.json')),{code:'ENOENT'});
});
test('crypto collector and pilot workflows are retired; manual tests never fetch sources or commit data',async()=>{
 for(const file of ['crypto-calendar.yml','xlm-pilot.yml'])await assert.rejects(fs.stat(path.join(ROOT,'.github/workflows',file)),{code:'ENOENT'});
 const workflow=await fs.readFile(path.join(ROOT,'.github/workflows/crypto-calendar-test.yml'),'utf8');
 assert.doesNotMatch(workflow,/update-crypto-calendar\.cjs|--preview|git (?:commit|push)|schedule:/);
 assert.match(workflow,/crypto-manual\.json/);
});
test('Pages source guard accepts Actions only; Jekyll, unknown configuration, denied and failed reads block publication',async()=>{
 const env={GH_TOKEN:'synthetic-token',GITHUB_REPOSITORY:'fixture/site'};
 const options={env,fetchImpl:async(url,request)=>{assert.equal(url,'https://api.github.com/repos/fixture/site/pages');assert.equal(request.headers.Authorization,'Bearer synthetic-token');assert.equal(request.redirect,'error');assert.equal(request.method,undefined);return Response.json({build_type:'workflow'});}};
 assert.deepEqual(await verifyPagesSource(options),{build_type:'workflow'});
 for(const config of [{build_type:'legacy',source:{branch:'main',path:'/'}},{},null])await assert.rejects(verifyPagesSource({env,fetchImpl:async()=>Response.json(config)}));
 for(const status of [403,404,500])await assert.rejects(verifyPagesSource({env,fetchImpl:async()=>new Response(null,{status})}),/publication blocked/);
 await assert.rejects(verifyPagesSource({env,fetchImpl:async()=>{throw new Error('fixture network failure');}}));
 await assert.rejects(verifyPagesSource({env:{},fetchImpl:async()=>assert.fail('No unauthenticated requests')}));
});

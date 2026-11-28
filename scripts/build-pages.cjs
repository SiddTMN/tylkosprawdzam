'use strict';
// The production artifact is an allowlist, never a recursive repository copy.
const fs=require('node:fs/promises'),path=require('node:path');
const {constants}=require('node:fs');
const crypto=require('../js/crypto-calendar-model.js');
const macro=require('../js/calendar-model.js');
const ROOT=path.resolve(__dirname,'..');
const PUBLIC_FILES=Object.freeze([
 'index.html','css/style.css',
 'js/app.js','js/macro-policy.js','js/treasury-model.js','js/calendar-model.js','js/calendar.js',
 'js/crypto-calendar-model.js','js/crypto-calendar.js','js/news.js','js/snapshot.js','js/dxy.js','js/global-markets.js',
 'data/macro-calendar.json','data/crypto-manual.json'
]);
async function verifyPagesSource({env=process.env,fetchImpl=fetch}={}){
 if(!env.GH_TOKEN||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY||''))throw new Error('Pages source check requires GitHub token and repository');
 const response=await fetchImpl(`${env.GITHUB_API_URL||'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/pages`,{
  headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${env.GH_TOKEN}`,'X-GitHub-Api-Version':'2022-11-28'},
  signal:AbortSignal.timeout(15000),redirect:'error'
 });
 if(!response.ok)throw new Error(`Cannot verify Pages source (HTTP ${response.status}); publication blocked`);
 const config=await response.json();
 if(config?.build_type!=='workflow')throw new Error('Publication blocked: Settings > Pages > Build and deployment > Source must be GitHub Actions; legacy branch/Jekyll publication is not protected by this artifact');
 return {build_type:config.build_type};
}
const MACRO_FILE='data/macro-calendar.json';
async function macroPackage(root,now){
 const filename=path.join(root,MACRO_FILE);
 let stat;
 try { stat=await fs.lstat(filename); }
 catch(error){
  if(error.code==='ENOENT')return macro.unavailableSnapshot(now);
  throw error;
 }
 if(!stat.isFile())throw new Error('Public file must be a regular file: '+MACRO_FILE);
 const data=JSON.parse(await fs.readFile(filename,'utf8'));
 const checked=macro.parseOfficialSnapshot(data,now,{allowExpired:true});
 if(checked.expired)return macro.unavailableSnapshot(now);
 return {schemaVersion:3,source:'official-macro',generatedAt:new Date(checked.generatedAt).toISOString(),
  queryTimezone:'UTC',displayTimezone:'Europe/Warsaw',range:macro.getRange(checked.generatedAt),
  sources:checked.sources,events:checked.events};
}
async function buildPages({root=ROOT,outputPath=path.join(ROOT,'_site'),now=Date.now()}={}){
 root=path.resolve(root);outputPath=path.resolve(outputPath);
 // Only the manual crypto dataset is published; archived collectors are independent.
 crypto.parseDataset(JSON.parse(await fs.readFile(path.join(root,'data/crypto-manual.json'),'utf8')),'manual',now);
 for(const file of PUBLIC_FILES)if(file!==MACRO_FILE&&!(await fs.lstat(path.join(root,file))).isFile())
  throw new Error('Public file must be a regular file: '+file);
 const macroArtifact=await macroPackage(root,now);
 try{if((await fs.readdir(outputPath)).length)throw new Error('Pages output must be empty; existing artifacts are preserved');}
 catch(error){if(error.code!=='ENOENT')throw error;}
 await fs.mkdir(outputPath,{recursive:true});
 for(const file of PUBLIC_FILES){
  const target=path.join(outputPath,file);await fs.mkdir(path.dirname(target),{recursive:true});
  if(file===MACRO_FILE)await fs.writeFile(target,JSON.stringify(macroArtifact,null,2)+'\n',{flag:'wx'});
  else await fs.copyFile(path.join(root,file),target,constants.COPYFILE_EXCL);
 }
 return [...PUBLIC_FILES].sort();
}
if(require.main===module)(async()=>{
 const args=process.argv.slice(2);
 if(args.length===1&&args[0]==='--check-source'){console.log(JSON.stringify(await verifyPagesSource()));return;}
 if(args.length>1||args[0]?.startsWith('--'))throw new Error('Use build-pages.cjs [empty-output-directory] or --check-source');
 const files=await buildPages({outputPath:args[0]});console.log(files.join('\n'));
})().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={PUBLIC_FILES,buildPages,verifyPagesSource};

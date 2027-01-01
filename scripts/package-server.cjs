// Build on a trusted machine. The target needs neither npm nor a Node installation.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname,'..');
const src = path.join(root,'apps','server');
const {version} = require(path.join(src,'package.json'));
const staging = path.join(root,'dist');
const output = path.join(staging,'MP-API-Server-'+version+'-win-x64');
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const assets = [
  ['runtime/node.exe','https://nodejs.org/dist/v24.24.0/win-x64/node.exe',
    '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'],
  ['runtime/LICENSE.txt','https://raw.githubusercontent.com/nodejs/node/v24.24.0/LICENSE',
    '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b'],
  ['MPApiServer.exe','https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW.NET461.exe',
    'b5066b7bbdfba1293e5d15cda3caaea88fbeab35bd5b38c41c913d492aadfc4f'],
  ['WinSW-LICENSE.txt','https://raw.githubusercontent.com/winsw/winsw/v2.12.0/LICENSE.txt',
    '1cdf703c10a70e5973bf3acf2a5eeabe7746237155b92db2034aeae26fdf7802'],
];
fs.mkdirSync(staging,{recursive:true});
if (fs.existsSync(output)) throw new Error('Move the existing build before packaging: '+output);
const dir = fs.mkdtempSync(path.join(staging,'server-stage-'));
fs.mkdirSync(path.join(dir,'runtime'));
for (const [name,url,hash] of assets) {
  const file=path.join(dir,name);
  execFileSync(process.platform==='win32'?'curl.exe':'curl',['-fsSL','--proto','=https','--retry','2','-o',file,url],{stdio:'inherit'});
  if (digest(file)!==hash) throw new Error('SHA256 mismatch: '+name);
}
for (const name of ['package.json','package-lock.json','MPApiServer.xml','README.md','UPDATE-04.md','UPDATE-05.md','UPDATE-06.md','UPDATE-061.md','server.example.json',
  'UPDATE-07.md','UPDATE-08.md','UPDATE-09.md','CHECK-09.sql','UPDATE-091.md','ANALYTICS-PLAN.md','promotions.cjs','queue.cjs','archive.cjs','catalog.cjs','execute.cjs','reports.cjs','server.cjs','listener.cjs','funnel.cjs','schema.sql','grant-runtime.sql']) {
  fs.copyFileSync(path.join(src,name),path.join(dir,name));
}
fs.writeFileSync(path.join(dir,'Server.cmd'),fs.readFileSync(path.join(src,'Server.cmd'),'utf8').replace(/\r?\n/g,'\r\n'));
execFileSync(process.execPath,[process.env.npm_execpath,'ci','--omit=dev','--ignore-scripts','--no-bin-links','--no-audit','--no-fund'],
  {cwd:dir,stdio:'inherit'});
require('./copy-server-core.cjs')(dir);
const files=fs.readdirSync(dir,{recursive:true}).sort().filter(f=>!fs.statSync(path.join(dir,f)).isDirectory());
if (files.some(f=>f.endsWith('.node'))) throw new Error('Unexpected native dependency');
fs.writeFileSync(path.join(dir,'SHA256SUMS.txt'),files.map(f=>digest(path.join(dir,f))+'  '+f.split(path.sep).join('/')).join('\n')+'\n');
fs.renameSync(dir,output);
console.log(output);

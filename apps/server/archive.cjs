const fs=require('node:fs/promises');
const path=require('node:path');
const {promisify}=require('node:util');
const gzip=promisify(require('node:zlib').gzip);
const gunzip=promisify(require('node:zlib').gunzip);
const GB=1024**3;
const file=(dir,id,n)=>path.join(dir,Number(id)+'-'+Number(n)+'.json.gz');
async function read(folder,id,n,hours) {
  const name=file(path.join(folder,'TempResponses'),id,n);
  if (!hours || Date.now()-(await fs.stat(name)).mtimeMs>=hours*3600000) throw Error('expired');
  return (await gunzip(await fs.readFile(name),{maxOutputLength:128*1024**2})).toString();
}
function archive(pool,folder) {
  const dir=path.join(folder,'TempResponses');
  let used=null, last=0;
  async function cleanup(settings,extra=0) {
    await fs.mkdir(dir,{recursive:true});
    const files=[];
    for (const name of await fs.readdir(dir)) {
      if(!/^\d+-\d+\.json\.gz$/.test(name)) continue;
      const full=path.join(dir,name);
      const stat=await fs.lstat(full);
      if(stat.isFile()) files.push({full,...stat});
    }
    used=files.reduce((s,f)=>s+f.size,0);
    for(const f of files.sort((a,b)=>a.mtimeMs-b.mtimeMs)) {
      if(settings.hours && Date.now()-f.mtimeMs<settings.hours*3600000 && used+extra<=settings.cap*GB) break;
      await fs.unlink(f.full);
      used-=f.size;
    }
    last=Date.now();
    await pool.query('UPDATE mp.storage SET used=$1 WHERE id=1',[used]);
  }
  async function tick() {
    const s=(await pool.query('SELECT * FROM mp.storage')).rows[0];
    if(Date.now()-last>=3600000 || !s.hours && used || used>s.cap*GB) await cleanup(s);
  }
  async function save(id,n,raw,credentials) {
    if(!raw) return 'empty';
    try {
      const s=(await pool.query('SELECT * FROM mp.storage')).rows[0];
      if(!s.hours) return 'off';
      for(const token of Object.values(credentials)) raw=raw.replaceAll(token,'[скрыто]');
      const data=await gzip(raw,{level:3});
      if(used===null || used+data.length>s.cap*GB) await cleanup(s,data.length);
      const disk=await fs.statfs(dir);
      if(disk.bavail*disk.bsize-data.length<s.reserve*GB || used+data.length>s.cap*GB) throw Error();
      await fs.writeFile(file(dir,id,n),data,{flag:'wx',mode:0o600});
      used+=data.length;
      await pool.query('UPDATE mp.storage SET used=$1,warning=NULL WHERE id=1',[used]);
      return 'saved';
    } catch {
      await pool.query("UPDATE mp.storage SET warning='Проверьте свободное место и права TempResponses'").catch(()=>{});
      return 'failed';
    }
  }
  return {save,tick};
}
module.exports={archive,read};

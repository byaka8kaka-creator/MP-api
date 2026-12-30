const fs=require('node:fs/promises');
const path=require('node:path');
const {prepare,persist,names}=require('../reports.cjs');

function timestamp(name) {
  const match=name.match(/(\d\d)\.(\d\d)\.(\d{4}) (\d\d)-(\d\d)-(\d\d)\.xlsx$/i);
  return match?match[3]+'-'+match[2]+'-'+match[1]+'T'+match.slice(4).join(':')+'+03:00':'';
}

async function collect(paths,folder,recursive) {
  const files=[];
  function add(file,error) {
    const name=folder?path.relative(paths[0],file):path.basename(file);
    if(error||(/\.xlsx$/i.test(file)&&!path.basename(file).startsWith('~$')))
      files.push({file,name,error,generated:timestamp(name)});
  }
  async function visit(dir) {
    let list;
    try { list=await fs.readdir(dir,{withFileTypes:true}); }
    catch {add(dir,'Не удалось прочитать папку.');return;}
    for(const entry of list) {
      const file=path.join(dir,entry.name);
      if(entry.isFile()) add(file);
      if(recursive&&entry.isDirectory()) await visit(file);
    }
  }
  if(folder) await visit(paths[0]);
  else for(const file of paths) add(file);
  return files.sort((a,b)=>a.generated.localeCompare(b.generated)||a.name.localeCompare(b.name));
}

// Count replacements and older versions under the import transaction's advisory lock.
async function stats(db,source,id,count) {
  if(source!=='ads'&&source!=='funnel') return {added:count,updated:0,older:0};
  const table=source==='ads'?'mp.wb_versions':'mp.funnel_versions';
  const extra=source==='ads'?'AND v.source=n.source AND v.dimensions=n.dimensions':'';
  const {rows:[r]}=await db.query(`SELECT
      count(*) FILTER(WHERE prior.latest>n.generated_at)::int AS older,
      count(*) FILTER(WHERE prior.latest<n.generated_at)::int AS updated
    FROM ${table} n CROSS JOIN LATERAL (
      SELECT max(v.generated_at) latest FROM ${table} v
      WHERE v.nm_id=n.nm_id AND v.day=n.day ${extra} AND v.import_id<>n.import_id
    ) prior WHERE n.import_id=$1`,[id]);
  return {...r,added:count-r.older-r.updated};
}

function session(pool,files) {
  const seen=new Map();
  async function processFile(index,write,generated) {
    const item=files[index];
    if(!Number.isInteger(index)||!item||item.error) throw Error('Выберите файл заново.');
    const {file}=item;
    if(write&&!item.approved) throw Error('Сначала проверьте файл.');
    if(!write&&item.approved) throw Error('Выберите файл заново.');
    const date=write?item.approved.generated:generated;
    const stat=await fs.lstat(file);
    if(!stat.isFile()) throw Error('Выберите обычный файл XLSX.');
    const report=await prepare(file,'auto',date);
    const {source,rows,checksum}=report;
    if(write) {
      if(item.approved.checksum!==checksum) throw Error('Файл изменился после проверки. Выберите его заново.');
      let counts;
      const saved=await persist(pool,report,async(db,count,id)=>{counts=await stats(db,source,id,count);});
      return saved.duplicate?{status:'duplicate'}:{status:'saved',...counts};
    }
    const token=Date.parse(date)+'/'+checksum;
    const days=rows.map(r=>r.day).filter(Boolean).sort();
    const meta={source:names[source],rows:rows.length,start:days[0],end:days.at(-1)};
    const conflict=seen.has(token)&&seen.get(token)!==index;
    const loaded=(await pool.query('SELECT 1 FROM mp.imports WHERE generated_at=$1 AND checksum=$2',[date,checksum])).rowCount;
    if(conflict||loaded) return {...meta,status:'duplicate',detail:loaded?'Уже загружен':'Повтор в списке'};
    seen.set(token,index);
    item.approved={checksum,generated:date};
    return {...meta,status:'ready'};
  }
  return {
    items:files.map(({name,error,generated})=>({name,error,generated})),
    async step(index,write=false,generated) {
      try { return await processFile(index,write,generated); }
      catch(e) {
        const detail=/^(Строка |Заголовки |Нет строк|Есть строки|Нужен |Укажите |Проверьте |Выберите |Файл изменился|Сначала )/.test(e.message)?e.message:
          e.code?'Проверьте файл и подключение к базе ('+e.code+').':'Не удалось прочитать XLSX. Проверьте формат книги.';
        return {status:'error',detail};
      }
    }
  };
}
module.exports={timestamp,collect,session};

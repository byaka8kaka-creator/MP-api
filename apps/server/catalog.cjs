const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = path.join(__dirname,fs.existsSync(path.join(__dirname,'src/core'))?'src/core':'../../src/core');
const {readConfig}=require(path.join(core,'config-package.cjs'));
const {stringify,parseJson}=require(path.join(core,'json.cjs'));
const {validateConnection,profileFor}=require(path.join(core,'model.cjs'));
const {connections}=require(path.join(core,'presets.cjs'));
const {isDeepStrictEqual:equal}=require('node:util');

function preset(id) {
  const value=validateConnection(connections.find(c=>c.id===id));
  return {origin:'preset',connections:new Map([[id,value]]),templates:new Map()};
}
function unpack(raw) {
  const pack=readConfig(raw.replace(/^\uFEFF/,''));
  if (!pack.connections.size) throw Error('Нет подключений.');
  return pack;
}
function merge(old,next) {
  if (!old) return next;
  // Never redirect existing credentials to a changed address or authentication scheme.
  if (old.account!==next.account || old.policyId!==next.policyId || !equal(old.limits,next.limits))
    throw Error('Конфликт настроек кабинета или лимитов.');
  const result={...old};
  for (const field of ['profiles','endpoints']) {
    const items=new Map(old[field].map(v=>[v.id,v]));
    for (const item of next[field]) {
      const current=items.get(item.id);
      if (current && !equal({...current,name:item.name},item))
        throw Error('Конфликт адреса API или профиля авторизации.');
      if (!current) items.set(item.id,item);
    }
    result[field]=[...items.values()];
  }
  return result;
}
async function plan(db,pack) {
  const existing=(await db.query('SELECT config FROM mp.connections')).rows.map(r=>r.config);
  const changes=[],templates=[],summary=[];
  for (const c of pack.connections.values()) {
    const old=existing.find(v=>v.id===c.id);
    if (!old && existing.some(v=>v.account===c.account && v.name.toLowerCase()===c.name.toLowerCase()))
      throw Error('Конфликт идентификаторов одноимённого подключения. Проверьте источник.');
    if (c.endpoints.some(e=>!e.url.startsWith('https://'))) throw Error('Конфликт адреса API. Требуется HTTPS.');
    const config=merge(old,c);
    if (!equal(old,config)) changes.push(config);
    summary.push(c.name+' · '+c.account+' · '+c.endpoints.map(e=>e.url).join(', '));
    if (!old) existing.push(c);
  }
  const known=new Map((await db.query('SELECT id,config,connection_id,revision FROM mp.templates WHERE origin=$1',[pack.origin])).rows.map(r=>[r.id,r]));
  let updated=0;
  for (const t of pack.templates.values()) {
    const prev=known.get(t.id);
    if (prev?.connection_id && prev.connection_id!==t.connectionId) throw Error('Конфликт привязки шаблона.');
    const json=stringify(t);
    if (prev?.config===json) continue;
    if (prev) updated++;
    templates.push([pack.origin,t.id,t.connectionId,json]);
    summary.push((prev?'Обновить':'Добавить')+' · '+t.name+' · '+t.method+' '+t.path);
  }
  const counts='Выгрузок в пакете '+(pack.jobs?.size??0)+' · Подключений с изменениями '+changes.length+' · Новых шаблонов '+(templates.length-updated)+
    ' · Обновлений '+updated+' · Без изменений '+(pack.templates.size-templates.length);
  return {changes,templates,counts,summary,prior:templates.map(([,id])=>known.get(id)?.revision)};
}
async function commit(pool,pack,preview) {
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('LOCK TABLE mp.connections,mp.templates IN SHARE ROW EXCLUSIVE MODE');
    const current=await plan(db,pack);
    if (!equal(current,preview)) throw Error('Обновите список и повторите импорт.');
    for (const c of current.changes) await db.query(`INSERT INTO mp.connections VALUES ($1,$2)
      ON CONFLICT(id) DO UPDATE SET config=excluded.config`,[c.id,c]);
    for (const args of current.templates) await db.query(`INSERT INTO mp.templates(origin,id,connection_id,config)
      VALUES ($1,$2,$3,$4) ON CONFLICT(origin,id) DO UPDATE SET config=excluded.config,
      revision=mp.templates.revision+1,updated_at=now()`,args);
    for(const job of pack.jobs?.values()??[]) {
      const definition=stringify({origin:pack.origin,entries:job.entries.map(({templateId,environment,values})=>({templateId,environment,values})),schedule:job.schedule});
      await db.query('INSERT INTO mp.jobs(id,name,definition) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [pack.origin+':'+job.id,job.name,definition]);
    }
    await db.query('COMMIT');
    return current.counts;
  } catch(e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
}

function key(folder,create=false) {
  const file=path.join(folder,'api-master.key');
  if (create && !fs.existsSync(file)) fs.writeFileSync(file,crypto.randomBytes(32),{flag:'wx',mode:0o600});
  const bytes=fs.readFileSync(file);
  if (bytes.length!==32) throw Error('Проверьте файл api-master.key.');
  return bytes;
}
function seal(secret,ids,values) {
  const nonce=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',secret,nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(ids)));
  const body=Buffer.concat([cipher.update(JSON.stringify(values),'utf8'),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),body]);
}
function unseal(secret,ids,data) {
  const cipher=crypto.createDecipheriv('aes-256-gcm',secret,data.subarray(0,12));
  cipher.setAAD(Buffer.from(JSON.stringify(ids)));
  cipher.setAuthTag(data.subarray(12,28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString());
}
async function credential(db,folder,action,{ids,values,expires=null,perpetual=false}) {
  if (!Array.isArray(ids)||ids.length!==3||!ids.every(v=>typeof v==='string')) throw Error();
  const [id,endpoint,profile]=ids;
  const config=(await db.query('SELECT config FROM mp.connections WHERE id=$1',[id])).rows[0]?.config;
  const fields=config?.profiles.find(p=>p.id===profile)?.headers;
  if (!fields?.length || !config.endpoints.some(e=>e.id===endpoint)) throw Error();
  const where=' WHERE connection_id=$1 AND endpoint=$2 AND profile=$3';
  if (action==='clearKey') {
    await db.query('DELETE FROM mp.credentials'+where,ids);
    return 'Ключ удалён с сервера. Для отзыва обратитесь к маркетплейсу.';
  }
  if (action==='checkKey') {
    const row=(await db.query('SELECT sealed FROM mp.credentials'+where,ids)).rows[0];
    unseal(key(folder),ids,row.sealed);
    return 'Ключ расшифрован. Запрос к API не выполнялся.';
  }
  if(typeof perpetual!=='boolean'||(expires!==null&&(perpetual||typeof expires!=='string'||
    !/^\d{4}-\d{2}-\d{2}$/.test(expires)||!Number.isFinite(Date.parse(expires))||
    new Date(expires).toISOString().slice(0,10)!==expires))) throw Error('Проверьте срок действия ключа.');
  if(action==='setExpiry') {
    const updated=await db.query('UPDATE mp.credentials SET expires_on=$4, perpetual=$5'+where,[...ids,expires,perpetual]);
    if(!updated.rowCount) throw Error('Обновите список ключей.');
    return 'Срок действия обновлён.';
  }
  if (action!=='saveKey'||!Array.isArray(values)||values.length!==fields.length||
      !values.every(v=>typeof v==='string' && /^[\x21-\x7e]{1,8192}$/.test(v))) throw Error('Проверьте поля авторизации. Уберите пробелы и переносы строк.');
  const first=(await db.query('SELECT * FROM mp.credentials LIMIT 1')).rows[0];
  const secret=key(folder,!first);
  if (first) unseal(secret,[first.connection_id,first.endpoint,first.profile],first.sealed);
  const sealed=seal(secret,ids,Object.fromEntries(fields.map((f,i)=>[f.key,values[i]])));
  await db.query(`INSERT INTO mp.credentials(connection_id,endpoint,profile,sealed,expires_on,perpetual) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT(connection_id,endpoint,profile) DO UPDATE SET sealed=excluded.sealed,changed_at=now(),
    expires_on=excluded.expires_on,perpetual=excluded.perpetual,rejected_at=NULL`,[...ids,sealed,expires,perpetual]);
  return 'Ключ сохранён для рабочего адреса API.';
}
async function catalog(db) {
  const configs=(await db.query('SELECT config FROM mp.connections ORDER BY id')).rows.map(r=>r.config);
  const keys=await keyStatus(db);
  const templates=(await db.query('SELECT origin,config,revision FROM mp.templates ORDER BY connection_id,id')).rows.map(row=>{
    const t=parseJson(row.config);
    const connection=configs.find(c=>c.id===t.connectionId);
    const {profile}=profileFor({connection,template:t,environment:'production'});
    const example=Object.fromEntries(t.parameters.filter(p=>p.reference?.mode!=='all' && (p.required || p.default!==undefined))
      .map(p=>[p.name,p.default??(p.type==='date'?{daysFromRun:-1}:null)]));
    const optional=t.parameters.filter(p=>!p.required && p.reference?.mode!=='all' && p.default===undefined).map(p=>({name:p.name,type:p.type}));
    const refs=t.parameters.filter(p=>p.reference).map(p=>({key:p.name,expand:p.reference.expand,encoding:p.encoding,filter:p.reference.filter,batch:p.batchSize}));
    return {optional,refs,safe:t.safeToRetry,example:stringify(example,null,2),origin:row.origin,id:t.id,period:t.period,parameters:t.parameters.map(v=>v.name),
      rows:t.response.rows,name:t.name,folder:t.folder,method:t.method,path:t.path,connection:t.connectionId,endpoint:t.endpointId,
      profile:profile?.id,revision:row.revision,published:t.published,
      dependencies:t.parameters.flatMap(p=>p.reference?[p.reference.templateId]:[])};
  });
  return {configs,keys,templates};
}
const daysLeft="expires_on-(now() AT TIME ZONE 'Europe/Moscow')::date";
async function keyStatus(db) {
  return (await db.query(`SELECT connection_id,endpoint,profile,changed_at,perpetual,rejected_at,
    to_char(expires_on,'YYYY-MM-DD') AS expires,${daysLeft} AS days FROM mp.credentials ORDER BY 1,2,3`)).rows;
}
const keyMatch='connection_id=$1 AND endpoint=$2 AND profile=$3';
function checkExpiry(row) {
  const {InputError}=require(path.join(core,'json.cjs'));
  if(!row) throw new InputError('Ключ удалён или заменён. Проверьте подключение и повторите запуск.');
  if(row.days<0) throw new InputError('Истёк срок действия API-ключа. Обновите его в «Подключения API».');
}
async function loadKey(db,folder,ids) {
  const row=(await db.query(`SELECT sealed,changed_at::text AS stamp,${daysLeft} AS days FROM mp.credentials WHERE ${keyMatch}`,ids)).rows[0];
  if(!row) throw Error('missing');
  checkExpiry(row);
  const identity=[...ids,row.stamp];
  const current=keyMatch+' AND changed_at=$4';
  return {
    credentials:unseal(key(folder),ids,row.sealed),
    async check() {
      checkExpiry((await db.query(`SELECT ${daysLeft} AS days FROM mp.credentials WHERE ${current}`,identity)).rows[0]);
    },
    async response(status) {
      if(status===401) await db.query('UPDATE mp.credentials SET rejected_at=now() WHERE '+current,identity);
      if(status>=200&&status<300) await db.query('UPDATE mp.credentials SET rejected_at=NULL WHERE rejected_at IS NOT NULL AND '+current,identity);
    }
  };
}
module.exports={core,loadKey,catalog,credential,keyStatus,unpack,preset,plan,commit};

async function revisions(db,{origin,id}) {
  const versions=(await db.query(`SELECT revision,config FROM mp.templates WHERE origin=$1 AND id=$2
    UNION ALL SELECT revision,config FROM mp.template_history WHERE origin=$1 AND id=$2 ORDER BY revision DESC`,[origin,id])).rows;
  return versions.map(v=>({revision:v.revision,config:stringify(parseJson(v.config),null,2)}));
}
async function edit(pool,{origin,id,revision,config},confirm) {
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    const {rows}=await db.query('SELECT id,config,revision,connection_id FROM mp.templates WHERE origin=$1',[origin]);
    const old=rows.find(r=>r.id===id);
    if (!old||old.revision!==revision) throw Error('Обновите список шаблонов.');
    const connection=(await db.query('SELECT config FROM mp.connections WHERE id=$1',[old.connection_id])).rows[0].config;
    const {validateTemplate,validateGraph,demand}=require(path.join(core,'model.cjs'));
    const raw=parseJson(config);
    demand(raw.id===id&&raw.connectionId===connection.id,'Нельзя менять ID и подключение.');
    const t={...validateTemplate(raw,connection),published:raw.published===true};
    const all=new Map(rows.map(r=>[r.id,parseJson(r.config)]));
    const previous=all.get(id);
    all.set(id,t);
    for(const item of all.values()) validateGraph(item,all);
    const changed=Object.keys({...previous,...t}).filter(k=>stringify(previous[k])!==stringify(t[k]));
    const users=[...all.values()].filter(item=>item.parameters.some(p=>p.reference?.templateId===id));
    const removed=previous.parameters.filter(p=>!t.parameters.some(q=>q.name===p.name));
    const jobs=(await db.query('SELECT name,definition FROM mp.jobs')).rows.filter(j=>{
      const def=parseJson(j.definition);
      return def.origin===origin&&def.entries.some(e=>e.templateId===id);
    });
    const details=['Выгрузки · '+(jobs.map(j=>j.name).join(', ')||'нет'),'Изменены поля · '+changed.join(', '),'Удалены параметры · '+(removed.map(p=>p.name).join(', ')||'нет'),
      'Зависят от шаблона · '+(users.map(u=>u.name).join(', ')||'нет')].join('\n');
    if (!changed.length || !await confirm(details)) {
      await db.query('ROLLBACK');
      return changed.length?'Изменения отменены.':'Нет изменений.';
    }
    await db.query('LOCK TABLE mp.templates IN SHARE ROW EXCLUSIVE MODE');
    const now=(await db.query('SELECT id,revision FROM mp.templates WHERE origin=$1',[origin])).rows;
    if(now.length!==rows.length||now.some(r=>!rows.some(v=>v.id===r.id&&v.revision===r.revision)))
      throw Error('Обновите список шаблонов.');
    await db.query('UPDATE mp.templates SET config=$3, revision=revision+1,updated_at=now() WHERE origin=$1 AND id=$2',[origin,id,stringify(t)]);
    await db.query('COMMIT');
    return 'Сохранена редакция '+(revision+1);
  } catch(e) { await db.query('ROLLBACK'); throw e; }
  finally {db.release();}
}
Object.assign(module.exports,{edit,revisions});

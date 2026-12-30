const {core}=require('./catalog.cjs');
const {readJson,parseJson,stringify,object,InputError}=require(core+'/json.cjs');
const {demand,inputValues}=require(core+'/model.cjs');
const {validateSchedule,schedulePeriodIssue}=require(core+'/schedule.cjs');
const {execute}=require('./execute.cjs');
const {archive}=require('./archive.cjs');

function slots(rule,from,to) {
  const step=rule.intervalMinutes??(rule.intervalHours?rule.intervalHours*60:1440);
  demand(Number.isInteger(step)&&step>=1&&step<=1440,'Проверьте интервал.');
  const minutes=s=>Number(s.slice(0,2))*60+Number(s.slice(3));
  const result=[];
  const date=new Date(Math.max(from,to-86400000));
  date.setHours(0,0,0,0);
  for(;date<=to;date.setDate(date.getDate()+1)) {
    if(!rule.days.includes(date.getDay())) continue;
    for(let i=minutes(rule.time);i<=minutes(rule.endTime??'23:59');i+=step) {
      const ms=new Date(date.getFullYear(),date.getMonth(),date.getDate(),0,i).getTime();
      if(ms>from&&ms<=to) result.push(ms);
    }
  }
  return result;
}
function rules(raw) {
  const list=raw==null?[]:[raw].flat();
  demand(list.length<=50,'Не более 50 правил.');
  return list.map(r=>{
    demand(object(r),"Проверьте расписание.");
    if(r.intervalMinutes===undefined) return validateSchedule(r);
    demand(Number.isInteger(r.intervalMinutes)&&r.intervalMinutes>0&&r.intervalMinutes<1440&&r.intervalHours===undefined,
      'Укажите intervalMinutes от 1 до 1439 без intervalHours.');
    const {endTime,...base}=r;
    demand(endTime===undefined||(/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(endTime)&&endTime>r.time),'Проверьте endTime.');
    return {...validateSchedule(base),intervalMinutes:r.intervalMinutes,endTime};
  });
}
async function snapshot(db,def,lookback) {
  demand(Array.isArray(def.entries)&&def.entries.length>0&&def.entries.length<=30,'Выберите от 1 до 30 источников.');
  const rows=(await db.query(`SELECT t.config,t.revision,c.config AS connection FROM mp.templates t
    JOIN mp.connections c ON c.id=t.connection_id WHERE origin=$1`,[def.origin])).rows;
  const map=new Map(rows.map(r=>[parseJson(r.config).id,r]));
  const sources=new Set();
  function include(id) {
    const row=map.get(id);
    demand(row,'Не найден шаблон '+id);
    if(!sources.has(row)) {
      sources.add(row);
      for(const p of parseJson(row.config).parameters) if(p.reference) include(p.reference.templateId);
    }
    return parseJson(row.config);
  }
  demand(def.entries.every(e=>object(e)&&object(e.values??{})&&object(e.dependencies??{})),"Проверьте параметры источников.");
  const templates=def.entries.map(e=>include(e.templateId));
  const issue=schedulePeriodIssue(rules(def.schedule),templates);
  demand(!issue,issue);
  const items=def.entries.map((e,i)=>{
    const t=templates[i];
    demand(!e.environment||e.environment==='production','Песочница не поддерживается.');
    const values={...e.values};
    if(lookback&&t.period) {
      values[t.period.from]={daysFromRun:-lookback};
      values[t.period.to]={daysFromRun:-1};
    }
    inputValues(t,values,true,new Date());
    return {id:t.id,origin:def.origin,revision:map.get(t.id).revision,params:stringify(values),
      dependencies:stringify(e.dependencies??{}),preview:false};
  });
  return {items,rows:[...sources]};
}
async function queue(db,name,data,job=null,slot=null,missed=false) {
  const r=await db.query(`INSERT INTO mp.queue(name,snapshot,job_id,slot,state,finished,progress)
    VALUES($1,$2,$3,$4,$5,CASE WHEN $5='missed' THEN now() END,$6)
    ON CONFLICT DO NOTHING RETURNING id`,[name,JSON.stringify(data),job,slot,missed?'missed':'queued',missed?'Пропущено при простое':'']);
  return r.rows[0]?.id;
}
async function action(pool,type,d) {
  if(type==='execute') {
    const s=await snapshot(pool,{origin:d.origin,entries:[{templateId:d.id,values:readJson(d.params,"Параметры запроса")}]});
    demand(s.items[0].revision===d.revision,'Обновите список шаблонов.');
    s.items=[d];
    return 'В очереди № '+await queue(pool,parseJson(s.rows[0].config).name,s);
  }
  if(type==='stop') {
    await pool.query(`UPDATE mp.queue SET cancel=true,state=CASE WHEN state='queued' THEN 'stopped' ELSE state END,
      finished=CASE WHEN state='queued' THEN now() ELSE finished END WHERE id=$1 AND finished IS NULL`,[d.id]);
    return 'Запрошена остановка.';
  }
  if(type==='storage') {
    await pool.query('UPDATE mp.storage SET hours=$1,cap=$2,reserve=$3',[d.hours,d.cap,d.reserve]);
    return 'Настройки хранения обновлены.';
  }
  if(type==='startJob') {
    const j=(await pool.query('SELECT * FROM mp.jobs WHERE id=$1',[d.id])).rows[0];
    return 'В очереди № '+await queue(pool,j.name,await snapshot(pool,parseJson(j.definition)),j.id);
  }
  if(type==='deleteJob') {
    const result=await pool.query('DELETE FROM mp.jobs WHERE id=$1 AND revision=$2',[d.id,d.revision]);
    demand(result.rowCount,'Обновите список выгрузок.');
    return 'Настройка удалена.';
  }
  if(type==='saveJob') {
    const def=readJson(d.definition,"Выгрузка");
    demand(d.name?.trim()&&object(def),'Укажите имя и настройки.');
    def.schedule=rules(def.schedule);
    demand(!d.enabled||def.schedule.length,'Добавьте расписание.');
    await snapshot(pool,def);
    const r=await pool.query(`INSERT INTO mp.jobs(id,name,definition,enabled) VALUES($1,$2,$3,$4)
      ON CONFLICT(id) DO UPDATE SET name=$2,definition=$3,enabled=$4,cursor_at=now(),revision=mp.jobs.revision+1
      WHERE mp.jobs.revision=$5`,[d.id||require('node:crypto').randomUUID(),d.name,stringify(def),!!d.enabled,d.revision??0]);
    demand(r.rowCount,'Обновите список выгрузок.');
    return 'Выгрузка сохранена.';
  }
  throw new InputError('Неизвестная команда.');
}
async function schedule(pool,now=Date.now()) {
  const jobs=(await pool.query("SELECT * FROM mp.jobs WHERE enabled AND cursor_at < now()-interval '10 seconds'")).rows;
  for(const job of jobs) {
    const def=parseJson(job.definition);
    const due=new Map();
    for(const rule of rules(def.schedule)) {
      const times=slots(rule,+job.cursor_at,now);
      for(const ms of times) {
        const previous=due.get(ms);
        due.set(ms,{missed:previous?.missed!==false && ms!==times.at(-1),days:Math.max(previous?.days||0,rule.lookbackDays||0)});
      }
    }
    for(const [ms,slot] of due) {
      try {
        const data=slot.missed?{}:await snapshot(pool,def,slot.days);
        await queue(pool,job.name,data,job.id,new Date(ms),slot.missed);
      } catch(e) {
        if(!(e instanceof InputError)) throw e;
        await queue(pool,job.name+' · '+e.message,{},job.id,new Date(ms),true);
      }
    }
    await pool.query('UPDATE mp.jobs SET cursor_at=$2 WHERE id=$1 AND revision=$3',[job.id,new Date(now),job.revision]);
  }
}
async function worker(pool,folder,options={}) {
  const lock=await pool.connect();
  const files=archive(pool,folder);
  let current,active,ticking=false,closed=false,task;
  if(!(await lock.query('SELECT pg_try_advisory_lock(209022,7) ok')).rows[0].ok) {
    lock.release(); throw Error('Уже работает исполнитель заданий.');
  }
  lock.on('error',()=>{if(!closed){closed=true;active?.abort();options.onLost?.();}});
  try {
    await pool.query("UPDATE mp.api_runs SET finished=now(),message='Прервано перезапуском' WHERE finished IS NULL AND queue_id IS NOT NULL");
    await pool.query("UPDATE mp.queue SET state='failed',finished=now(),progress='Прервано перезапуском. Проверьте журнал API.' WHERE state='running'");
  } catch(e) {lock.release(true);throw e;}
  async function processOne(row) {
    current=row.id;
    active=new AbortController();
    let state='done',message='';
    try {
      const data=JSON.parse(row.snapshot);
      for(const [i,input] of data.items.entries()) {
        active.signal.throwIfAborted();
        const result=await execute(pool,folder,input,{...options,signal:active.signal,queueId:row.id,
          snapshot:data.rows,runDay:row.slot,archive:files.save,progress:value=>{
            const detail=typeof value==='string'?{label:value}:value;
            detail.label=(i+1)+'/'+data.items.length+' · '+detail.label;
            pool.query("UPDATE mp.queue SET progress=$2 WHERE id=$1 AND state='running'",[row.id,JSON.stringify(detail)]).catch(()=>{});
          }});
        message+=result+' ';
      }
    } catch(e) {state=active.signal.aborted?'stopped':'failed';message=e instanceof InputError?e.message:'Ошибка выполнения';}
    try { await pool.query("UPDATE mp.queue SET state=$2,progress=$3,finished=now(),snapshot='{}' WHERE id=$1",[row.id,state,message]); }
    finally {current=null;active=null;}
  }
  async function tick() {
    if(ticking||closed)return;
    ticking=true;
    try {
      await pool.query('UPDATE mp.storage SET heartbeat=now()');
      if(current && (await pool.query('SELECT cancel FROM mp.queue WHERE id=$1',[current])).rows[0]?.cancel) active?.abort();
      await schedule(pool);
      if(!current&&!closed) {
        await files.tick().catch(()=>{});
        const row=(await pool.query(`UPDATE mp.queue SET state='running',started=now() WHERE id=(
          SELECT id FROM mp.queue WHERE state='queued' ORDER BY id LIMIT 1) AND state='queued' RETURNING *`)).rows[0];
        if(row) task=processOne(row).catch(()=>console.error('Не удалось завершить задание'));
      }
    } catch(e) {console.error('Очередь',e.code??'error');}
    finally {ticking=false;}
  }
  const timer=setInterval(tick,1500);
  await tick();
  return async()=>{closed=true;clearInterval(timer);while(ticking)await new Promise(r=>setTimeout(r,50));
    active?.abort();await task;lock.release(true);};
}
module.exports={worker,action,schedule,slots,snapshot};

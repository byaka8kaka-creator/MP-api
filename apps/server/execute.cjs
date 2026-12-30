const {core,loadKey}=require('./catalog.cjs');
const {formats,parseReport,persist,names}=require('./reports.cjs');
const {createHash}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const {InputError,parseJson,stringify,get,object}=require(core+'/json.cjs');
const {receive}=require(core+'/runner.cjs');
const {extractReferences}=require(core+'/datasets.cjs');
const {LimitScheduler}=require(core+'/limits.cjs');
const {profileFor,batches,inputValues,responseRows,initialPosition,nextPosition,demand}=require(core+'/model.cjs');
const limiter=new LimitScheduler();
const reports=new Map([
  ['seller-analytics-api.wildberries.ru/api/analytics/v3/sales-funnel/products','funnel'],
  ['seller-analytics-api.wildberries.ru/api/analytics/v1/stocks-report/wb-warehouses','wb'],
  ['seller-analytics-api.wildberries.ru/api/analytics/v1/stocks-report/seller-warehouses','fbs'],
  ['discounts-prices-api.wildberries.ru/api/v2/list/goods/filter','prices'],
  ['advert-api.wildberries.ru/api/advert/v4/fullstats','ads']
]);
const hosts=new Set([...Array.from(reports.keys(),k=>k.split('/')[0]),'marketplace-api.wildberries.ru',
  'statistics-api.wildberries.ru','api-seller.ozon.ru','api.partner.market.yandex.ru','common-api.wildberries.ru']);
function destination(url,method) {
  const kind=reports.get(url.host+url.pathname);
  demand(url.protocol==='https:' && hosts.has(url.host) &&
    (method==='GET'||(method==='POST' && ['wb','fbs','funnel'].includes(kind))),
    'Этот адрес или метод не поддерживается для чтения в версии 0.8.');
  return kind;
}

// Match the XLSX importer, including its validation, dimension keys and optional fields.
function normalize(kind,records,template) {
  const labels=kind==='funnel'?['Артикул WB','Артикул продавца','Название','Бренд','Статистика (JSON)']:formats[kind].split('|');
  const fields={
    funnel:'product.nmId product.vendorCode product.title product.brandName statistic',
    ads:'advertId nmId date placement conversionType currency views clicks ctr cpc sum atbs orders cr shks sumPrice canceled avgPos',
    prices:'nmID vendorCode sizes',
    wb:'nmId chrtId warehouseId warehouseName regionName countryName cargoType quantity inWayToClient inWayFromClient',
    fbs:'nmId chrtId warehouseId warehouseName regionName countryName cargoType quantity'
  }[kind].split(' ');
  const paths=labels.map(label=>template.response.columns.find(c=>c.name===label)?.path);
  const sheet={
    getRow:()=>({values:[undefined,...labels]}),
    eachRow:fn=>records.forEach((row,i)=>fn({getCell:n=>{
      const path=fields[n-1];
      let value=get(row,path);
      if (value==null && paths[n-1]) value=get(row,paths[n-1]);
      if (path==='regionName') value??=row.region;
      if (path==='countryName') value??=row.country;
      if (path==='warehouseName') value??=row.warehouse;
      if (path==='sizes'||path==='statistic') value=stringify(value);
      return {value:value??null};
    }},i+2))
  };
  return parseReport(sheet,kind);
}

function rateDelay(headers,attempt,seconds) {
  const hint=Number(headers?.get('x-ratelimit-retry'));
  return 1000*(hint>0 && hint<=86400?hint:Math.min(3600,seconds*2**(attempt-1)));
}
function sampleOf(raw,credentials) {
  let text=raw;
  for (const token of Object.values(credentials)) text=text.replaceAll(token,'[скрыто]');
  return text.length>262144?text.slice(0,262144)+'… [фрагмент]':text;
}
async function execute(pool,folder,input,{fetcher=globalThis.fetch,signal,progress=()=>{},scheduler=limiter,queueId,snapshot,runDay,archive}={}) {
  const db=await pool.connect();
  let locked=false,job,requests=0,status=null,bytes=0;
  try {
    locked=(await db.query('SELECT pg_try_advisory_lock(209022,6) AS ok')).rows[0].ok;
    demand(locked,'На сервере уже выполняется запрос.');
    const {id,origin,preview,maxAttempts=3,delaySeconds=20}=input;
    demand(Number.isInteger(maxAttempts)&&maxAttempts>=1&&maxAttempts<=6&&Number.isInteger(delaySeconds)&&delaySeconds>=1&&delaySeconds<=600,'Проверьте число попыток и интервал.');
    let accumulated=0;
    const templates=new Map((snapshot??(await db.query(`SELECT t.config,t.revision,c.config AS connection FROM mp.templates t
      JOIN mp.connections c ON c.id=t.connection_id WHERE origin=$1`,[origin])).rows).map(r=>{
      const template=parseJson(r.config);
      return [template.id,{template,connection:r.connection,revision:r.revision,environment:'production'}];
    }));
    const root=templates.get(id);
    demand(root && typeof preview==='boolean' && root.revision===input.revision,'Обновите список шаблонов.');
    await db.query("UPDATE mp.api_runs SET finished=now(),message='Прервано' WHERE finished IS NULL");
    job=(await db.query(`INSERT INTO mp.api_runs(template,preview,message,queue_id) VALUES ($1,$2,'Выполняется',$3) RETURNING id,started`,
      [root.template.name,preview,queueId])).rows[0];
    // The desktop resolver also uses the host time zone for relative datetimes.
    const day=runDay??job.started;
    let params,inputs;
    try { params=parseJson(input.params); inputs=parseJson(input.dependencies||'{}'); }
    catch { throw new InputError('Проверьте синтаксис JSON.'); }
    demand(object(params)&&object(inputs),'Параметры должны быть объектами JSON.');
    const cache=new Map();
    const visiting=new Set();
    async function run(key,values) {
      if (cache.has(key)) return cache.get(key);
      const source=templates.get(key);
      demand(source&&!visiting.has(key),'Проверьте зависимости шаблонов.');
      visiting.add(key);
      const {template:t,connection}=source;
      const {endpoint,profile}=profileFor(source);
      const base=new URL(endpoint.url);
      demand(base.pathname==='/' && profile?.headers.length,'Проверьте базовый URL и профиль авторизации.');
      const kind=destination(new URL(t.path,base),t.method);
      if (key===id&&!preview) demand(kind,'Для этого метода доступна только проверка первой страницы.');
      let auth;
      try { auth=await loadKey(db,folder,[connection.id,endpoint.id,profile.id]); }
      catch(e) { if(e instanceof InputError) throw e; throw new InputError('Проверьте ключ для '+endpoint.name+' / '+profile.name+'.'); }
      const {credentials}=auth;
      demand(!t.parameters.some(p=>p.reference?.mode==='all' && Object.hasOwn(values,p.name)),
        'Параметр из справочника заполняется автоматически. Удалите его из JSON.');
      const resolved=inputValues(t,values,true,day);
      for (const p of t.parameters) {
        const ref=p.reference;
        if (!ref) continue;
        const dep=await run(ref.templateId,inputs[ref.templateId]??{});
        const list=new Map();
        for await(const v of extractReferences(dep.records,{...ref,refresh:'run'},resolved)) list.set(stringify(v),v);
        demand(list.size,'Справочник не вернул значений после фильтра.');
        if (ref.mode==='all') resolved[p.name]=[...list.values()];
        else if (resolved[p.name]!==undefined) {
          const selected=ref.mode==='many'?resolved[p.name]:[resolved[p.name]];
          demand(selected.every(v=>list.has(stringify(v))),'Выбранное значение отсутствует в справочнике.');
        }
      }
      const records=[];
      const pagination=t.pagination;
      const testing=preview && key===id;
      let batch=0;
      for (const part of batches(source,inputValues(t,resolved))) {
        batch++;
        let position=initialPosition(pagination),count=0;
        const seen=new Set();
        for (let page=0;position;page++) {
          signal?.throwIfAborted();
          demand(page<(pagination.maxPages??1)&&!seen.has(stringify(position)),'Курсор повторился или превышен лимит страниц.');
          seen.add(stringify(position));
          let retry='',attemptNo;
          const http=await receive(source,part,position,credentials,{
            signal,limiter:scheduler,maxAttempts,rateDelay:(h,n)=>rateDelay(h,n,delaySeconds),
            wait:(ms,s)=>wait(ms,undefined,{signal:s}),
            errorBytes:1024*1024,
            onRaw:archive?async raw=>{
              const flag=await archive(job.id,requests,raw,credentials);
              await db.query('UPDATE mp.api_attempts SET archive=$3 WHERE run_id=$1 AND seq=$2',[job.id,requests,flag]);
            }:undefined,
            onWait:ms=>progress({until:Date.now()+ms,label:retry||'Ожидание лимита'}),
            onRetry:async(ms,n)=>{
              retry=(status?'HTTP '+status:'Сеть')+' · попытка '+(n+1)+' из '+maxAttempts;
              await db.query('UPDATE mp.api_attempts SET retry_ms=$3 WHERE run_id=$1 AND seq=$2',[job.id,requests,ms]);
            },
            onNetworkError:(_,ms,code)=>db.query('UPDATE mp.api_attempts SET network=$3,elapsed_ms=$4 WHERE run_id=$1 AND seq=$2',[job.id,requests,code,ms]),
            onRequest:async n=>{
              await auth.check();
              demand(requests<10000,'Превышено 10 000 запросов.');
              attemptNo=n;
              status=null;
              progress(t.name+' · запрос '+(++requests)+' · часть '+batch+' · стр. '+(page+1)+' · строк '+accumulated+' · попытка '+n);
              await db.query('UPDATE mp.api_runs SET requests=$2 WHERE id=$1',[job.id,requests]);
            },
            onResponse:async(code,_,ms)=>{
              await auth.response(code);
              status=code;
              return db.query('UPDATE mp.api_attempts SET status=$3,elapsed_ms=$4 WHERE run_id=$1 AND seq=$2',[job.id,requests,code,ms]);
            },
            fetcher:async(url,opts)=>{
              destination(url,opts.method);
              if(url.origin!==base.origin || (kind && url.pathname!==t.path)) throw Error('Address changed');
              const ids=kind==='ads'?url.searchParams.getAll('advertIds').flatMap(s=>s.split(',')):null;
              if(ids && (!ids.length || ids.length>50 || ids.some(v=>!/^\d+$/.test(v)))) throw new InputError('Проверьте advertIds. Требуется от 1 до 50 ID.');
              await db.query(`INSERT INTO mp.api_attempts(run_id,seq,path,batch,page,attempt,advert_ids)
                VALUES($1,$2,$3,$4,$5,$6,$7)`,[job.id,requests,t.path,batch,page+1,attemptNo,ids]);
              return fetcher(url,opts);
            }
          });
          bytes+=Buffer.byteLength(http.raw);
          demand(bytes<=128*1024*1024,'Ответы превысили 128 МБ. Уменьшите период.');
          const rows=responseRows(t.response,http.payload,http.status,part);
          accumulated+=rows.length;
          const sample=!archive&&batch===1&&page===0&&(kind || t.path==='/adv/v1/promotion/count')
            ?sampleOf(http.raw,credentials):null;
          await db.query('UPDATE mp.api_attempts SET received=$3,sample=$4 WHERE run_id=$1 AND seq=$2',
            [job.id,requests,rows.length,sample]);
          count+=rows.length;
          for (const row of rows) records.push(row);
          if (testing) break;
          position=nextPosition(pagination,http.payload,rows,position,part,count,http.url);
        }
        if (testing) break;
      }
      visiting.delete(key);
      cache.set(key,{records,kind});
      return cache.get(key);
    }
    const {records,kind}=await run(id,params);
    signal?.throwIfAborted();
    const finish=(client,text)=>client.query(
      'UPDATE mp.api_runs SET finished=now(),status=$2,message=$3 WHERE id=$1',[job.id,status,text]);
    let message=preview?'Первая страница · строк '+records.length+'. Без записи.':'Нет строк. Без записи.';
    if (kind && records.length) {
      const rows=normalize(kind,records,root.template);
      const cards=new Set(rows.map(r=>r.nm_id)).size;
      const summary=kind==='funnel'?' · заказано '+rows.reduce((n,r)=>n+r.metrics.orderCount,0):
        ['wb','fbs'].includes(kind)?' · остаток '+rows.reduce((n,r)=>n+r.payload['Количество'],0)+' шт.':'';
      message=names[kind]+(preview?' · первая страница без записи':' · загрузка')+
        ' · строк '+rows.length+' · карточек '+cards+summary;
      if (!preview) {
        progress('Сохранение в PostgreSQL');
        const result=await persist(pool,{source:kind,generated:job.started.toISOString(),rows,
          filename:'API #'+job.id,checksum:createHash('sha256').update(JSON.stringify(rows)).digest('hex')},
          async client=>{
            signal?.throwIfAborted();
            await finish(client,message);
          });
        if (result.duplicate) message='Этот снимок уже сохранён.';
        else return message+' · запросов '+requests;
      }
    }
    await finish(db,message);
    return message+' · запросов '+requests;
  } catch(e) {
    const message=signal?.aborted?'Остановлено':e.status?'HTTP '+e.status+' · '+({401:'Проверьте ключ',403:'Нет доступа',429:'Лимит запросов'}[e.status]||'Ошибка API'):
      e instanceof InputError?e.message.slice(0,320):/^Строка /.test(e.message)?e.message:'Проверьте схему базы и формат ответа.';
    if(job) await db.query('UPDATE mp.api_runs SET finished=now(),status=$2,message=$3 WHERE id=$1',[job.id,status,message]);
    throw new InputError(message);
  } finally {
    try { if(locked) await db.query('SELECT pg_advisory_unlock(209022,6)'); }
    finally { db.release(); }
  }
}
module.exports={rateDelay,execute,normalize,destination};

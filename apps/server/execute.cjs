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
    'Этот адрес или метод не поддерживается для чтения в версии 0.6.');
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

async function execute(pool,folder,input,{fetcher=globalThis.fetch,signal,progress=()=>{},scheduler=limiter}={}) {
  const db=await pool.connect();
  let locked=false,job,requests=0,status=null,bytes=0;
  try {
    locked=(await db.query('SELECT pg_try_advisory_lock(209022,6) AS ok')).rows[0].ok;
    demand(locked,'На сервере уже выполняется запрос.');
    const {id,origin,preview}=input;
    const templates=new Map((await db.query(`SELECT t.config,t.revision,c.config AS connection FROM mp.templates t
      JOIN mp.connections c ON c.id=t.connection_id WHERE origin=$1`,[origin])).rows.map(r=>{
      const template=parseJson(r.config);
      return [template.id,{template,connection:r.connection,revision:r.revision,environment:'production'}];
    }));
    const root=templates.get(id);
    demand(root && typeof preview==='boolean' && root.revision===input.revision,'Обновите список шаблонов.');
    await db.query("UPDATE mp.api_runs SET finished=now(),message='Прервано' WHERE finished IS NULL");
    job=(await db.query(`INSERT INTO mp.api_runs(template,preview,message) VALUES ($1,$2,'Выполняется') RETURNING id,started`,
      [root.template.name,preview])).rows[0];
    // The desktop resolver also uses the host time zone for relative datetimes.
    const day=job.started;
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
      let credentials;
      try { credentials=await loadKey(db,folder,[connection.id,endpoint.id,profile.id]); }
      catch { throw new InputError('Проверьте ключ для '+endpoint.name+' / '+profile.name+'.'); }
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
      for (const part of batches(source,inputValues(t,resolved))) {
        let position=initialPosition(pagination),count=0;
        const seen=new Set();
        for (let page=0;position;page++) {
          signal?.throwIfAborted();
          demand(page<(pagination.maxPages??1)&&!seen.has(stringify(position)),'Курсор повторился или превышен лимит страниц.');
          seen.add(stringify(position));
          const http=await receive(source,part,position,credentials,{
            signal,limiter:scheduler,wait:(ms,s)=>wait(ms,undefined,{signal:s}),
            onWait:ms=>progress('Ожидание лимита · '+Math.ceil(ms/1000)+' с'),
            onRetry:()=>{},onNetworkError:()=>{},
            onRequest:async()=>{
              demand(requests<10000,'Превышено 10 000 запросов.');
              progress(t.name+' · запрос '+(++requests));
              await db.query('UPDATE mp.api_runs SET requests=$2 WHERE id=$1',[job.id,requests]);
            },
            onResponse:code=>{status=code;},
            fetcher:(url,opts)=>{
              destination(url,opts.method);
              if(url.origin!==base.origin || (kind && url.pathname!==t.path)) throw Error('Address changed');
              return fetcher(url,opts);
            }
          });
          bytes+=Buffer.byteLength(http.raw);
          demand(bytes<=128*1024*1024,'Ответы превысили 128 МБ. Уменьшите период.');
          const rows=responseRows(t.response,http.payload,http.status,part);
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
module.exports={execute,normalize,destination};

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { Pool } = require('pg');
const Excel = require('exceljs');
const { accessPolicy, user, decide, createServer } = require('./server.cjs');
const { parseRows, importFunnel, summary } = require('./funnel.cjs');
const { connectServer } = require('../../src/core/server-client.cjs');

test('only loopback or the configured private LAN', () => {
  const local = accessPolicy('127.0.0.1');
  assert.ok(local('127.0.0.1'));
  assert.ok(!local('192.168.10.1'));
  const allowed = accessPolicy('192.168.10.1',['192.168.10.0/24']);
  assert.ok(allowed('192.168.10.100'));
  assert.ok(!allowed('192.168.11.100'));
  assert.ok(!allowed('::ffff:192.168.10.1'));
  for (const host of ['0.0.0.0','::','8.8.8.8','localhost']) {
    assert.throws(() => accessPolicy(host,['192.168.0.0/16']));
  }
  for (const subnets of [[],['0.0.0.0/0'],['10.0.0.0/7'],['192.168.1.1'],['127.0.0.0/8']]) {
    assert.throws(() => accessPolicy('10.0.0.2',subnets));
  }
});

function data(count,day='2026-12-20') {
  const book = new Excel.Workbook();
  const sheet = book.addWorksheet('WB');
  sheet.addRow(['Артикул WB','Артикул продавца','Название','Бренд','Статистика (JSON)']);
  const metrics = { period:{ start:day,end:day }, orderCount:404,buyoutCount:count,cancelCount:9 };
  sheet.addRow([123,'5651234у','Корм','WB', JSON.stringify({selected:metrics,past:{orderCount:1}})]);
  return book;
}

test('daily selected only, preserve article suffix, reject conflicting rows', () => {
  const sheet = data(339).worksheets[0];
  const [item] = parseRows(sheet);
  assert.equal(item.sku,'5651234у');
  assert.equal(item.metrics.orderCount,404);
  assert.equal(item.metrics.past,undefined);
  sheet.addRow(data(185).worksheets[0].getRow(2).values);
  assert.throws(() => parseRows(sheet),/Строка 3/);
  assert.throws(() => parseRows(data(100,'2026-02-31').worksheets[0]));
});

const dbName = process.env.MP_TEST_DB;
test('isolated PostgreSQL + TLS + desktop enrolment', { skip: !dbName }, async t => {
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const pool = new Pool({database:dbName});
  t.after(() => pool.end());
  assert.equal((await pool.query("SELECT to_regnamespace('mp')")).rows[0].to_regnamespace,null);
  const sql = await fs.readFile(__dirname+'/schema.sql','utf8');
  await pool.query(sql);
  await pool.query(sql);
  const folder = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-test-'));
  const file = folder + '/daily.xlsx';
  t.after(() => fs.rm(folder,{recursive:true,force:true}));
  const recent = '2026-12-28T13:41:22+03:00';
  t.mock.timers.enable({ apis:['Date'],now:Date.UTC(2027,0,1) });
  await data(339).xlsx.writeFile(file);
  await importFunnel(pool,file,recent);
  assert.ok((await importFunnel(pool,file,recent)).duplicate);
  await data(185).xlsx.writeFile(file);
  await assert.rejects(importFunnel(pool,file,recent),/отменён/);
  await importFunnel(pool,file,'2026-12-24T11:00:00Z');
  await data(123,'2026-12-18').xlsx.writeFile(file);
  await importFunnel(pool,file,recent);
  const {prepare,persist,coverage}=require('./reports.cjs');
  const book=new Excel.Workbook();
  const sheet=book.addWorksheet('prices');
  sheet.addRow(['nmID','vendorCode','sizes']);
  sheet.addRow([91,'5651111у','[{"sizeID":51,"discountedPrice":200}]']);
  await book.xlsx.writeFile(file);
  const snapshot=await prepare(file,'prices',recent);
  assert.equal((await persist(pool,snapshot)).versions,1);
  assert.ok((await persist(pool,snapshot)).duplicate);
  await persist(pool,{...snapshot,generated:'2026-12-28T11:00:00+03:00'});
  assert.equal((await pool.query('SELECT * FROM mp.wb_versions')).rowCount,2);
  assert.ok((await coverage(pool)).some(g=>g.s==='funnel' && g.start==='2026-12-19'));
  await assert.rejects(prepare(file,'fbs',recent),/Заголовки/);
  const ad={source:'ads',generated:recent,checksum:'a',filename:'ad.xlsx',
    rows:[{nm_id:1,day:'2026-12-18',dimensions:'[1]',payload:{orders:4}}]};
  await persist(pool,ad);
  await persist(pool,{...ad,generated:'2026-12-20T12:00:00Z',rows:[{...ad.rows[0],payload:{orders:1}}]});
  await assert.rejects(persist(pool,{...ad,checksum:'b'}),/отменён/);
  assert.deepEqual((await pool.query('SELECT payload FROM mp.ad_current')).rows,[{payload:{orders:4}}]);
  t.mock.timers.reset();
  const days = await summary(pool);
  assert.equal(days[0].buyouts,'339');
  assert.equal(days[1].products,null);
  const server = createServer(pool,{host:'127.0.0.1',cert:process.env.MP_TEST_CERT,key:process.env.MP_TEST_KEY});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const password = require('node:crypto').randomBytes(18).toString('hex');
  await user(pool,'tester',password);
  const devices = new Map();
  const check = (pw=password,id='1')=>connectServer({
    setting:k=>devices.get(k),saveSetting:(k,v)=>devices.set(k,v),
  }, {encrypt:x=>x,decrypt:x=>x}, {id}, {
    address:'https://127.0.0.1:'+server.address().port,login:'tester',password:pw,
  });
  await assert.rejects(check('bad'),/логин/);
  const request = await check();
  assert.equal(request.status,'pending');
  assert.equal(request.days,undefined);
  await decide(pool,request.id,'approved');
  assert.deepEqual((await check()).days,days);
  assert.equal((await check(password,'2')).status,'pending');
  await decide(pool,request.id,'revoked');
  assert.equal((await check()).status,'revoked');
  await assert.rejects(decide(pool,request.id,'approved'));
});

test('administration and changing the active listener without restarting', {skip:!dbName}, async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const pool = new Pool({database:dbName});
  const { administer } = require('./administration.cjs');
  const { listen } = require('./listener.cjs');
  const freePort = async () => {
    const s = require('node:net').createServer();
    await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
    const port = s.address().port;
    await new Promise(resolve=>s.close(resolve));
    return port;
  };
  const cfg = {host:'127.0.0.1',port:await freePort(),cert:process.env.MP_TEST_CERT,key:process.env.MP_TEST_KEY};
  const action = (name,data)=>administer(pool,cfg,name,data);
  const listener=await listen(pool,cfg);
  t.after(()=>listener.stop());
  t.after(()=>pool.end());
  const login='manager';
  const password=require('node:crypto').randomBytes(18).toString('hex');
  await action('create',{login,password});
  const devices=new Map();
  const connect=(pw=password)=>connectServer({setting:k=>devices.get(k),saveSetting:(k,v)=>devices.set(k,v)},
    {encrypt:x=>x,decrypt:x=>x},{id:1},{address:'https://127.0.0.1:'+cfg.port,login,password:pw});
  const {id}=await connect();
  await action('approve',{id});
  assert.equal((await connect()).status,'approved');
  await action('disable',{login});
  await assert.rejects(connect(),/логин/);
  await action('enable',{login});
  await action('reset',{login,password:password+'a'});
  await assert.rejects(connect(),/логин/);
  assert.equal((await connect(password+'a')).status,'approved');
  await action('revoke',{id});
  const view=await action('overview');
  assert.equal(view.listener.online,true);
  assert.equal(view.listener.port,cfg.port);
  assert.equal(view.devices.find(d=>d.id===id).status,'revoked');
  assert.doesNotMatch(JSON.stringify(view),/digest|verifier|password|salt/);
  await assert.rejects(action('network',{host:'0.0.0.0',port:1234,allowed:[]}));
  await assert.rejects(action('network',{host:'127.0.0.1',port:0,allowed:[]}));
  const next=await freePort();
  await action('network',{host:'127.0.0.1',port:next,allowed:[]});
  await new Promise(resolve=>setTimeout(resolve,5400));
  const result=await action('overview');
  assert.equal(result.listener.port,next);
  assert.equal(result.listener.online,true);
  await assert.rejects(connect(),/сеть/);
});

test('standalone CLI needs no PATH or database for self-test', async () => {
  const path = require('node:path');
  const output = require('node:child_process').execFileSync(process.execPath,
    [path.join(__dirname,'server.cjs'),'self-test'],
    { cwd:require('node:os').tmpdir(), env:{PATH:''}, encoding:'utf8' });
  assert.ok(output.includes(require('./package.json').version));
  assert.match(output,/\| OK\s*$/);
  for (const [file,exe] of [['Server.cmd','%~dp0runtime\\node.exe'],['MPApiServer.xml','%BASE%\\runtime\\node.exe']]) {
    assert.ok((await fs.readFile(path.join(__dirname,file),'utf8')).includes(exe));
  }
});

function desktopPackage() {
  const {connections,templates}=require('../../src/core/presets.cjs');
  const source=templates.find(t=>t.id==='wb-orders');
  const child={...source,id:'dependent',parameters:[...source.parameters,
    {name:'parentId',type:'integer',where:'query',reference:{templateId:source.id,path:'id',mode:'one'}}]};
  return {format:'mp-api-config',version:2,origin:'office',connections:[connections[0]],templates:[child,source]};
}

test('desktop package validates and orders request dependencies',()=>{
  const {unpack}=require('./catalog.cjs');
  const doc=desktopPackage();
  assert.deepEqual([...unpack(JSON.stringify(doc)).templates.keys()],['wb-orders','dependent']);
  doc.templates.pop();
  assert.throws(()=>unpack(JSON.stringify(doc)));
});

test('server catalog, repeat import, key isolation and endpoint conflicts',{skip:!dbName},async t=>{
  const api=require('./catalog.cjs');
  const pool=new Pool({database:dbName});
  t.after(()=>pool.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-keys-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const save=async pack=>api.commit(pool,pack,await api.plan(pool,pack));
  const doc=desktopPackage();
  const pack=api.unpack(JSON.stringify(doc));
  await save(api.preset('wildberries'));
  await save(pack);
  await save(pack);
  const data={ids:['wildberries','marketplace','default'],values:['example-private-value']};
  await api.credential(pool,dir,'saveKey',data);
  await api.credential(pool,dir,'checkKey',data);
  const view=await api.catalog(pool);
  assert.equal(view.configs.length,1);
  assert.equal(view.templates.length,2);
  assert.equal(view.templates[0].revision,1);
  assert.equal(view.keys.length,1);
  assert.ok(!JSON.stringify(view).includes(data.values[0]));
  const sealed=(await pool.query('SELECT sealed FROM mp.credentials')).rows[0].sealed;
  assert.ok(!sealed.includes(data.values[0]));
  doc.templates[0].name='Changed';
  await save(api.unpack(JSON.stringify(doc)));
  assert.equal((await api.catalog(pool)).templates.find(v=>v.name==='Changed').revision,2);
  const identity={origin:doc.origin,id:'dependent'};
  const versions=await api.revisions(pool,identity);
  assert.equal(versions.length,2);
  const rollback={...identity,revision:2,config:versions[1].config};
  await api.edit(pool,rollback,async()=>true);
  assert.equal((await api.revisions(pool,identity))[0].revision,3);
  await assert.rejects(api.edit(pool,rollback,async()=>true),/Обновите/);
  pack.connections.get('wildberries').endpoints[0].url='https://invalid.example/';
  await assert.rejects(save(pack),/Конфликт/);
  await api.credential(pool,dir,'checkKey',data);
  await fs.rename(dir+'/api-master.key',dir+'/saved');
  await assert.rejects(api.credential(pool,dir,'saveKey',data));
  await api.credential(pool,dir,'clearKey',data);
  assert.equal((await api.catalog(pool)).keys.length,0);
});

test('API adapters use the same price and warehouse keys as spreadsheets',()=>{
  const {normalize,destination}=require('./execute.cjs');
  const template={response:{columns:[]}};
  const stock={nmId:42,chrtId:70,warehouseId:-30,warehouseName:'Склад',quantity:0};
  assert.equal(normalize('fbs',[stock],template)[0].payload['Количество'],0);
  assert.equal(normalize('wb',[{...stock,inWayToClient:2,inWayFromClient:0}],template)[0].dimensions,'[70,-30,null]');
  assert.equal(normalize('prices',[{nmID:42,vendorCode:'5655555у',sizes:[{sizeID:1,discountedPrice:49}]}],template)[0].payload.size.discountedPrice,49);
  assert.throws(()=>destination(new URL('https://example.org'),'GET'));
  assert.throws(()=>destination(new URL('https://advert-api.wildberries.ru/adv/v1/start'),'POST'));
});

test('server executes daily pages and dependent ad requests with no partial writes',{skip:!dbName},async t=>{
  const api=require('./catalog.cjs');
  const {execute}=require('./execute.cjs');
  const pool=new Pool({database:dbName});
  t.after(()=>pool.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-run-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const config=desktopPackage();
  config.origin='office06';
  config.connections[0].endpoints.push({id:'adv',name:'Реклама',url:'https://advert-api.wildberries.ru'});
  const base={safeToRetry:true,connectionId:'wildberries',published:true,method:'GET',endpointId:'adv',response:{rows:'rows'}};
  config.templates=[
    {...base,id:'count',name:'Список',path:'/adv/v1/promotion/count',response:{rows:'adverts'}},
    {...base,id:'ads',name:'Статистика',path:'/api/advert/v4/fullstats',parameters:[
      {name:'advertIds',where:'query',encoding:'csv',type:'array',items:{type:'integer'},batchSize:2,
        reference:{mode:'all',refresh:'run',templateId:'count',filter:{path:'status',values:[9]},expand:'advert_list',path:'advertId'}}]},
    {...base,id:'daily',name:'Воронка',method:'POST',endpointId:'analytics',path:'/api/analytics/v3/sales-funnel/products',
      response:{rows:'data.products'},parameters:[
        {name:'dateFrom',type:'date',where:'body',key:'selectedPeriod.start',required:true},
        {name:'dateTo',type:'date',where:'body',key:'selectedPeriod.end',required:true},
        {name:'limit',type:'integer',where:'body',default:1}],
      pagination:{type:'offset',target:'body',parameter:'offset',initial:0,sizeParameter:'limit',end:'short'},
      period:{from:'dateFrom',to:'dateTo',daysPerRequest:1}}
  ];
  config.jobs=[{id:'sales',name:'Daily',format:'xlsx',entries:[{templateId:'daily',
    values:{dateFrom:{daysFromRun:-1},dateTo:{daysFromRun:-1}}}],schedule:{days:[1],time:'09:00'}}];
  const pack=api.unpack(JSON.stringify(config));
  await api.commit(pool,pack,await api.plan(pool,pack));
  await api.commit(pool,pack,await api.plan(pool,pack));
  const jobs=(await pool.query('SELECT * FROM mp.jobs')).rows;
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].enabled,false);
  assert.equal(JSON.parse(jobs[0].definition).schedule.time,'09:00');
  for (const ep of ['analytics','adv']) await api.credential(pool,dir,'saveKey',{ids:['wildberries',ep,'default'],values:['test-token']});
  const input={id:'daily',revision:1,origin:config.origin,preview:true,params:'{"dateFrom":"2026-10-01","dateTo":"2026-10-02"}'};
  const calls=[];
  const fetcher=async(url,opts)=>{
    assert.equal(opts.headers.get('authorization'),'test-token');
    assert.equal(opts.redirect,'manual');
    const {selectedPeriod:period,offset}=JSON.parse(opts.body);
    assert.equal(period.start,period.end);
    calls.push([period.start,offset]);
    return Response.json({data:{products:offset?[]:[{product:{nmId:885,vendorCode:'5657777'},
      statistic:{selected:{period,orderCount:1,buyoutCount:0,cancelCount:0}}}]}});
  };
  const total=async()=>Number((await pool.query('SELECT count(*) FROM mp.imports')).rows[0].count);
  const initial=await total();
  await execute(pool,dir,input,{fetcher});
  assert.equal(calls.length,1);
  assert.equal(await total(),initial);
  input.preview=false;
  await assert.rejects(execute(pool,dir,input,{fetcher:(...args)=>calls.length===2?
    Response.json({detail:'test-token'},{status:401}):fetcher(...args)}),/401/);
  assert.equal(await total(),initial);
  calls.length=0;
  await execute(pool,dir,input,{fetcher});
  assert.deepEqual(calls,[['2026-10-01',0],['2026-10-01',1],['2026-10-02',0],['2026-10-02',1]]);
  assert.equal(await total(),initial+1);
  const parts=[];
  await execute(pool,dir,{...input,id:'ads',params:'{}'},{fetcher:async url=>{
    if(url.pathname.endsWith('count'))return Response.json({adverts:[
      {status:9,advert_list:[1,2,2,3].map(advertId=>({advertId}))},{status:4,advert_list:[{advertId:4}]}]});
    const ids=url.searchParams.get('advertIds');
    parts.push(ids);
    return Response.json({rows:ids.split(',').map(id=>({advertId:Number(id),nmId:25,date:'2026-11-02',placement:'search',
      conversionType:'direct',currency:'RUB',views:1,clicks:0,ctr:0,cpc:0,sum:0,atbs:0,orders:0,cr:0,shks:0,sumPrice:0,canceled:0}))});
  }});
  assert.deepEqual(parts,['1,2','3']);
  const details=(await pool.query('SELECT * FROM mp.api_attempts WHERE run_id=(SELECT max(id) FROM mp.api_runs) ORDER BY seq')).rows;
  assert.equal(JSON.parse(details[0].sample).adverts.length,2);
  assert.deepEqual(details.slice(1).map(r=>r.advert_ids),[['1','2'],['3']]);
  let retries=0;
  await execute(pool,dir,{...input,preview:true,maxAttempts:2,delaySeconds:1},{fetcher:(...args)=>retries++===0?
    Response.json({detail:'test-token'},{status:429}):fetcher(...args)});
  const attempts=(await pool.query('SELECT * FROM mp.api_attempts WHERE run_id=(SELECT max(id) FROM mp.api_runs) ORDER BY seq')).rows;
  assert.deepEqual(attempts.map(r=>r.status),[429,200]);
  assert.equal(attempts[0].retry_ms,'1000');
  assert.doesNotMatch(JSON.stringify(attempts),/test-token/);
  assert.equal(await total(),initial+2);
  assert.doesNotMatch(JSON.stringify((await pool.query('select * from mp.api_runs')).rows),/test-token/);
});

test('minute intervals, inclusive end and exclusive cursor',()=>{
  const {slots}=require('./queue.cjs');
  const at=m=>+new Date(2026,1,1,9,m);
  assert.deepEqual(slots({time:'09:00',days:[0],endTime:'09:45',intervalMinutes:15},at(0),at(60)),[at(15),at(30),at(45)]);
});

test('server queue, schedule overlap, worker and temporary responses',{skip:!dbName},async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const api=require('./catalog.cjs');
  const {action,worker,schedule}=require('./queue.cjs');
  const {read,archive}=require('./archive.cjs');
  const pool=new Pool({database:dbName});
  t.after(()=>pool.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-worker-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const role=(await pool.query("SELECT 1 FROM pg_roles WHERE rolname='mp_runtime'")).rowCount;
  if(role) await pool.query(await fs.readFile('grant-runtime.sql','utf8'));
  const runtime=new Pool({database:dbName,options:role?'-c role=mp_runtime':''});
  t.after(()=>runtime.end());
  await pool.query('DELETE FROM mp.credentials; UPDATE mp.storage SET reserve=0');
  await api.credential(pool,dir,'saveKey',{ids:['wildberries','analytics','default'],values:['test-token']});
  const values={dateFrom:'2026-10-01',dateTo:'2026-10-01'};
  const rule={days:[0,1,2,3,4,5,6],time:'00:00',intervalMinutes:1};
  const data={id:'test',name:'test',enabled:true,definition:JSON.stringify({origin:'office06',
    entries:[{templateId:'daily',values}],schedule:[rule,{...rule,intervalMinutes:2}]})};
  await action(pool,'saveJob',data);
  await assert.rejects(action(pool,'saveJob',data));
  await pool.query("UPDATE mp.jobs SET cursor_at=now()-interval '5 minutes' WHERE id='test'");
  const now=new Date(); now.setHours(now.getHours()-1,10,0,0);
  await pool.query("UPDATE mp.jobs SET cursor_at=$1 WHERE id='test'",[new Date(+now-300000)]);
  await schedule(runtime,+now);
  const due=(await pool.query("SELECT * FROM mp.queue WHERE job_id='test'")).rows;
  assert.equal(due.length,5);
  assert.equal(due.filter(r=>r.state==='queued').length,1);
  await action(pool,'stop',{id:due.find(r=>r.state==='queued').id});
  await pool.query('UPDATE mp.jobs SET enabled=false');
  await action(pool,'execute',{origin:'office06',id:'daily',revision:1,params:JSON.stringify(values),preview:false});
  const stop=await worker(runtime,dir,{fetcher:async(_,opts)=>{
    const {selectedPeriod:period,offset}=JSON.parse(opts.body);
    return Response.json({data:{products:offset?[]:[{product:{nmId:886,vendorCode:'5657778'},
      statistic:{selected:{period,orderCount:1,buyoutCount:0,cancelCount:0}}}]}});
  }});
  try {
    let q;
    for(let i=0;i<100;i++){
      q=(await pool.query('SELECT * FROM mp.queue ORDER BY id DESC LIMIT 1')).rows[0];
      if(q.finished)break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(q.state,'done',q.progress);
    const run=(await pool.query('SELECT id FROM mp.api_runs WHERE queue_id=$1',[q.id])).rows[0];
    assert.deepEqual(JSON.parse(await read(dir,run.id,2,48)),{data:{products:[]}});
    assert.equal((await pool.query('SELECT 1 FROM mp.funnel_versions WHERE nm_id=886')).rowCount,1);
    await pool.query('UPDATE mp.storage SET hours=0');
    await archive(runtime,dir).tick();
    await assert.rejects(read(dir,run.id,1,48));
  } finally {await stop();}
});

test('0.8 XLSX selection, recursive option and timestamps without guessing mtime',async t=>{
  const {collect,timestamp}=require('./admin/batch.cjs');
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-select-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(dir+'/child');
  for(const name of ['test.xlsx','~$test.xlsx','child/report 25.11.2025 13-00-05.XLSX','skip.csv'])
    await fs.writeFile(dir+'/'+name,'');
  assert.equal((await collect([dir],true,false)).length,1);
  const items=await collect([dir],true,true);
  assert.equal(items.length,2);
  assert.equal(items[0].generated,'');
  assert.equal(items[1].generated,'2025-11-25T13:00:05+03:00');
  assert.equal(timestamp('discounts.xlsx'),'');
});

test('0.8 batch import previews, detects file changes, keeps latest, skips duplicates and rolls back conflicts',{skip:!dbName},async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const {session}=require('./admin/batch.cjs');
  const pool=new Pool({database:dbName});
  t.after(()=>pool.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-xlsx-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const files=Array.from({length:7},(_,i)=>({file:dir+'/'+i+'.xlsx'}));
  const day='2024-06-01';
  for(const [i,f] of files.entries()) await data(i,day).xlsx.writeFile(f.file);
  await fs.copyFile(files[0].file,files[1].file);
  await fs.writeFile(files[2].file,'not xlsx');
  const batch=session(pool,files);
  const date=d=>'2024-06-0'+d+'T12:00:00+03:00';
  const review=(i,d)=>batch.step(i,false,date(d));
  assert.equal((await review(0,3)).status,'ready');
  assert.equal((await review(1,3)).status,'duplicate');
  assert.equal((await review(2,3)).status,'error');
  for(const [i,d] of [[3,4],[4,2],[5,4],[6,5]])assert.equal((await review(i,d)).source,'Воронка');
  assert.equal((await pool.query('SELECT 1 FROM mp.funnel_versions WHERE day=$1',[day])).rowCount,0);
  assert.equal((await batch.step(0,true)).added,1);
  assert.equal((await batch.step(3,true)).updated,1);
  assert.equal((await batch.step(4,true)).older,1);
  assert.match((await batch.step(5,true)).detail,/тем же временем/);
  await fs.copyFile(files[0].file,files[6].file);
  assert.match((await batch.step(6,true)).detail,/изменился/);
  assert.equal((await session(pool,files).step(1,false,date(3))).status,'duplicate');
  const {rows:[current]}=await pool.query('SELECT metrics FROM mp.funnel_current WHERE day=$1',[day]);
  assert.equal(current.metrics.buyoutCount,3);
  assert.equal((await pool.query('SELECT 1 FROM mp.funnel_versions WHERE day=$1',[day])).rowCount,3);
});

test('0.8 key dates, 401 and diagnostics with the runtime role',{skip:!dbName},async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const api=require('./catalog.cjs');
  const pool=new Pool({database:dbName});
  t.after(()=>pool.end());
  const role=(await pool.query("SELECT 1 FROM pg_roles WHERE rolname='mp_runtime'")).rowCount;
  const runtime=new Pool({database:dbName,options:role?'-c role=mp_runtime':''});
  t.after(()=>runtime.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-dates-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await pool.query('DELETE FROM mp.credentials');
  const ids=['wildberries','analytics','default'];
  const date=async n=>(await pool.query("SELECT to_char((now() AT TIME ZONE 'Europe/Moscow')::date+$1::int,'YYYY-MM-DD') AS day",[n])).rows[0].day;
  const save=()=>api.credential(pool,dir,'saveKey',{ids,values:['test-token']});
  const expiry=async n=>api.credential(pool,dir,'setExpiry',{ids,expires:await date(n)});
  const status=async()=>(await api.keyStatus(pool))[0];
  await save();
  assert.equal((await status()).days,null);
  await expiry(7);
  assert.equal((await status()).days,7);
  await assert.rejects(api.credential(pool,dir,'setExpiry',{ids,expires:'2026-02-31'}));
  const old=await api.loadKey(runtime,dir,ids);
  await expiry(-1);
  await assert.rejects(old.check(),/Истёк/);
  let calls=0;
  const exec=()=>require('./execute.cjs').execute(runtime,dir,{origin:'office06',id:'daily',revision:1,preview:true,
    params:'{"dateFrom":"2026-10-01","dateTo":"2026-10-01"}'},{fetcher:async()=>{calls++;return Response.json({},{status:401});}});
  await assert.rejects(exec(),/Истёк/);
  assert.equal(calls,0);
  await expiry(0);
  await assert.rejects(exec(),/401/);
  assert.equal(calls,1);
  assert.ok((await status()).rejected_at);
  await old.response(200);
  assert.equal((await status()).rejected_at,null);
  await api.credential(pool,dir,'setExpiry',{ids,perpetual:true});
  assert.equal((await status()).perpetual,true);
  await save();
  await assert.rejects(old.check(),/заменён/);
  const diag=await require('./administration.cjs').administer(pool,{},'diagnostics');
  assert.ok(diag.pg.port);
  assert.ok(!JSON.stringify(diag).includes('test-token'));
});

function promoBook() {
  const b=new Excel.Workbook();
  b.addWorksheet('свод 2026');
  const header=['Номенклатура.Артикул','Товар','25.12-15.01',1,'Скидка на согласование','Акционная цена','МРЦ для МП с 01.09.26'];
  const s=b.addWorksheet('25.12-15.01');
  s.addRow(header);
  s.addRow(['5651111у','Товар','Все и Хаммер ВБ 25-27.12','все',0.15,{formula:'100-15',result:85},100]);
  s.addRow([5651112,'Товар','все ОСГ','все ОСГ',0.5,50,100]);
  s.addRow([5651113,'Товар','озон+яндекс',null,0.2,80,100]);
  s.addRow([5651114,'Товар','кто может',null,null,0,100]);
  const prev=b.addWorksheet('10.12-25.12');
  prev.addRow([...header.slice(0,2),'10.12-25.12',...header.slice(3)]);
  prev.addRow(['5651111у','Товар','все','все',0.1,90,100]);
  b.addWorksheet('свод 2025');
  b.addWorksheet('10.12-23.12').addRow(['Другая структура']);
  return b;
}
function priceBook(price) {
  const b=new Excel.Workbook();
  const s=b.addWorksheet('Отчёт');
  s.addRow(['Код','Бренд','Категория','Артикул','Название','Уровень цены (РРЦ) руб.',
    'www.wildberries.ru, Первый, ООО',null,'www.ozon.ru, Второй',null]);
  s.addRow([null,null,null,null,null,null,'Цена','%','Цена','%']);
  s.addRow(['5651234у','WB',null,'1234567890123','Товар',100,price,null,100,null]);
  s.addRow([5660101,null,null,null,null,75,0,null,null,null]);
  b.addWorksheet('Summary data').addRow(['Не использовать']);
  return b;
}
test('0.9 calendar separates scopes, deduplicates flags and preserves price types',()=>{
  const {calendar}=require('./admin/market.cjs');
  const result=calendar(promoBook(),2026);
  assert.equal(result.summary.sheets.length,2);
  assert.equal(result.terms[0].buyer_min,85);
  assert.equal(result.terms[0].market_min,100);
  assert.equal(result.terms[0].sku,'5651111у');
  assert.equal(result.terms[0].ends,'2027-01-15');
  const hammer=result.events.filter(e=>e.kind==='Хаммер');
  assert.equal(hammer.length,1);
  assert.equal(hammer[0].platform,'WB');
  assert.equal(hammer[0].ends,'2026-12-27');
  assert.equal(result.events.filter(e=>e.kind==='ОСГ').length,3);
  assert.equal(result.events.filter(e=>e.line===4&&e.platform==='WB').length,0);
  assert.equal(result.summary.unknown,1);
  assert.throws(()=>calendar(promoBook(),2027),/Нет листов/);
});
test('0.9 Priceva imports only positive observations and reads the code rather than the barcode',()=>{
  const {priceva,reportStamp}=require('./admin/market.cjs');
  const stamp=reportStamp('Копия priceva_2026_12_18_060710_Otchet.xlsx');
  const p=priceva(priceBook(91),stamp);
  assert.equal(p.scope,'2026-12-18T06:07:10');
  assert.equal(p.products.length,2);
  assert.equal(p.offers.length,2);
  assert.equal(p.offers[0].sku,'5651234у');
  assert.equal(p.offers[0].seller,'Первый, ООО');
  assert.equal(p.summary.violations,1);
  assert.throws(()=>priceva(priceBook(80),'2026-02-31T12:00:00'),/время/);
});
test('0.9 import revisions, conflicts, restoration, daily boundaries and XLSX verification',{skip:!dbName},async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const api=require('./admin/market.cjs');
  const db=new Pool({database:dbName});
  t.after(()=>db.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-market-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=dir+'/test.xlsx';
  await promoBook().xlsx.writeFile(file);
  const cal=api.selection(db,'calendar',[file]);
  await cal.step(0,'2026',false);
  assert.equal((await api.history(db)).length,0);
  await cal.step(0,null,true);
  const days=(await db.query("SELECT * FROM mp.promo_days WHERE platform='WB' AND sku='5651111у' ORDER BY day")).rows;
  assert.equal(days.length,37);
  assert.equal(days.filter(d=>d.transition).length,1);
  assert.equal(days.find(d=>d.transition).buyer_min,null);
  assert.equal(days.filter(d=>d.kinds.includes('Хаммер')).length,3);
  const stamp='2026-12-18T06:07:10';
  const session=()=>api.selection(db,'priceva',[file]);
  const first=session();
  await priceBook(88).xlsx.writeFile(file);
  await first.step(0,stamp,false);
  const a=await first.step(0,null,true);
  assert.equal((await session().step(0,stamp,false)).status,'duplicate');
  const other=session();
  await other.step(0,'2026-12-19T06:07:10',false);
  await priceBook(95).xlsx.writeFile(file);
  await assert.rejects(other.step(0,null,true),/изменился/);
  const second=session();
  assert.equal((await second.step(0,stamp,false)).current,a.id);
  const b=await second.step(0,null,true);
  const pct=async()=>Number((await api.browse(db,{kind:'priceva',mode:'below'}))[0].pct);
  assert.equal(await pct(),5);
  await api.restore(db,a.id,b.id);
  assert.equal(await pct(),12);
  await assert.rejects(api.restore(db,a.id,b.id),/Обновите/);
  assert.equal((await db.query('SELECT count(*)::int n FROM mp.priceva_current')).rows[0].n,2);
  assert.ok((await api.browse(db,{kind:'calendar',mode:'review'})).length);
});

test('0.9 WB orders remain unique with two sellers, overlapping campaigns and a missing observation',{skip:!dbName},async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const api=require('./admin/market.cjs');
  const db=new Pool({database:dbName});
  t.after(()=>db.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-context-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=dir+'/prices.xlsx';
  const book=priceBook(89);
  const sheet=book.worksheets[0];
  sheet.getCell('A3').value='5651111у';
  sheet.getCell('I1').value='www.wildberries.ru, Другой';
  await book.xlsx.writeFile(file);
  const s=api.selection(db,'priceva',[file]);
  await s.step(0,'2026-12-25T10:10:10',false);
  await s.step(0,null,true);
  const i=await db.query("INSERT INTO mp.imports(generated_at,checksum,row_count) VALUES(now(),'ctx-test',2) RETURNING id");
  await db.query(`INSERT INTO mp.funnel_versions(day,nm_id,generated_at,import_id,sku,title,brand,metrics)
    VALUES('2026-12-25',955,now(),$1,'5651111у','','','{"orderCount":7}'),
    ('2026-12-25',956,now(),$1,'5651111','','','{"orderCount":3}')`,[i.rows[0].id]);
  const rows=(await db.query("SELECT * FROM mp.wb_market_days WHERE day='2026-12-25' AND sku in ('5651111у','5651111')")).rows;
  assert.equal(rows.length,2);
  const discounted=rows.find(r=>r.sku==='5651111у');
  assert.equal(discounted.orders,'7');
  assert.equal(discounted.sellers,'2');
  assert.equal(discounted.transition,true);
  assert.equal(discounted.below_rrp,true);
  assert.equal(rows.find(r=>r.sku==='5651111').below_rrp,null);
});

test('0.9.1 recovers extended ranges from old calendars including split dates',()=>{
  const {windows}=require('./promotions.cjs');
  const sheets=['10.11-25.11','08.09-20.09','04.06-24.06','02.04-19.04'].map(title=>{
    const [starts,ends]=title.split('-').map(x=>'2026-'+x.split('.').reverse().join('-'));
    return {title,starts,ends};
  });
  const warnings=['09.11-24.11','9.09-15.09, 16-22','03.06-24.06','03.04-19.04'].map((h,i)=>
    sheets[i].title+' · заголовок '+h+' отличается. Границы взяты из названия листа.');
  assert.deepEqual(windows({sheets,warnings}).map(r=>[r.starts,r.ends]),[
    ['2026-11-09','2026-11-25'],['2026-09-08','2026-09-22'],['2026-06-03','2026-06-24'],['2026-04-02','2026-04-19']]);
});

test('0.9.1 atomic promotion edits, explicit participation, undo and safe carry across revisions',{skip:!dbName},async t=>{
  assert.match(dbName,/^mp_test_[a-z0-9_]+$/);
  const api=require('./admin/market.cjs'),{edit,audit}=require('./admin/edits.cjs');
  const db=new Pool({database:dbName});
  t.after(()=>db.end());
  const dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'mp-promo-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=dir+'/test.xlsx';
  async function prepare(offset,extra=false) {
    const b=new Excel.Workbook(),s=b.addWorksheet('10.11-25.11');
    s.addRow(['Артикул','Товар','09.11-24.11','Скидка на согласование','Акционная цена','МРЦ для МП']);
    for(let i=0;i<offset;i++)s.addRow([]);
    const test=['5651234у','A','распродажа 70%',null,null,1157];
    s.addRow(test);
    s.addRow(['5651234','B','все',0.15,2034,2394]);
    if(extra)s.addRow(test);
    await b.xlsx.writeFile(file);
    const batch=api.selection(db,'calendar',[file]);
    const preview=await batch.step(0,'2026',false);
    assert.equal(preview.summary.sheets[0].starts,'2026-11-09');
    return {preview,save:choices=>batch.step(0,null,true,choices)};
  }
  const first=await (await prepare(0)).save();
  const browse=()=>api.browse(db,{kind:'calendar'});
  const [normal,sale]=(await browse()).sort((a,b)=>a.sku.length-b.sku.length);
  assert.deepEqual(sale.v.platforms,[]);
  assert.equal(sale.v.first,'2026-11-09');
  assert.equal(normal.v.platforms.length,3);
  assert.equal((await api.browse(db,{kind:'calendar',search:'70%'})).length,1);
  const items=[sale,normal];
  for(const changes of [{discount:-5},{last:'2026-02-31'},{first:'2026-11-29'},{kind:'Хаммер'},{actual:{Ozon:'yes'}}])
    await assert.rejects(edit(db,{items,changes}),api.Invalid);
  assert.equal((await audit(db,sale.id)).length,0);
  assert.equal(await edit(db,{items,changes:{platforms:['WB','Ozon'],actual:{WB:'yes',Ozon:'no'},discount:70,auto:true},note:'Тест'}),2);
  await assert.rejects(edit(db,{items,changes:{discount:15}}),/изменились/);
  const daily=await db.query("SELECT * FROM mp.promo_days WHERE sku='5651234у' AND day='2026-11-09' ORDER BY platform");
  assert.equal(daily.rowCount,2);
  assert.equal(daily.rows[0].confirmed_kinds,null);
  assert.deepEqual(daily.rows[1].confirmed_kinds,['Распродажа']);
  assert.equal(daily.rows[1].buyer_min,'347');
  assert.equal(daily.rows[1].transition,true);
  const latest=async id=>(await browse()).find(r=>r.id===id);
  const rev=(await latest(sale.id)).revision;
  await edit(db,{items:[await latest(normal.id)],restore:'0'});
  assert.equal((await latest(normal.id)).buyer_min,'2034');
  const second=await prepare(1);
  assert.equal(second.preview.transfer.automatic,1);
  await edit(db,{items:[await latest(sale.id)],restore:'0'});
  await assert.rejects(second.save(),/изменились/);
  await edit(db,{items:[await latest(sale.id)],restore:rev});
  assert.equal((await audit(db,sale.id)).at(-1).note,'Тест');
  const next=await (await prepare(2)).save();
  const carried=(await browse()).find(r=>r.sku===sale.sku);
  assert.equal(carried.buyer_min,'347');
  assert.ok((await audit(db,carried.id))[0].origin);
  await assert.rejects(edit(db,{items:[sale],restore:'0'}),/изменились/);
  const third=await prepare(2,true);
  const [q]=third.preview.transfer.questions;
  assert.equal(q.options.length,2);
  await assert.rejects(third.save(),/Подтвердите/);
  assert.equal((await api.history(db)).find(f=>f.active&&f.kind==='calendar').id,next.id);
  const last=await third.save({[q.revision]:q.options[1].slot});
  assert.equal((await browse()).filter(r=>r.buyer_min==='347').length,1);
  await api.restore(db,first.id,last.id);
  assert.equal((await latest(sale.id)).buyer_min,'347');
  assert.equal((await db.query("SELECT discount FROM mp.promo_terms WHERE file_id=$1 AND sku=$2",[first.id,sale.sku])).rows[0].discount,null);
});

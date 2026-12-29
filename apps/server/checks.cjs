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
  pack.connections.get('wildberries').endpoints[0].url='https://invalid.example/';
  await assert.rejects(save(pack),/Конфликт/);
  await api.credential(pool,dir,'checkKey',data);
  await fs.rename(dir+'/api-master.key',dir+'/saved');
  await assert.rejects(api.credential(pool,dir,'saveKey',data));
  await api.credential(pool,dir,'clearKey',data);
  assert.equal((await api.catalog(pool)).keys.length,0);
});

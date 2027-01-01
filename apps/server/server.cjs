const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const { randomUUID, randomBytes, scrypt, timingSafeEqual, createHash } = require('node:crypto');
const derive = require('node:util').promisify(scrypt);
const { Pool } = require('pg');
const { importFunnel, summary } = require('./funnel.cjs');

const networks = [['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]];
function contains(ip, base, bits) {
  const block = new net.BlockList();
  block.addSubnet(base, bits);
  return block.check(ip);
}

function accessPolicy(host, allowed = []) {
  if (host === '127.0.0.1') return ip => ip === host;
  const privateIP = ip => net.isIPv4(ip) && networks.some(([base, bits]) => contains(ip, base, bits));
  if (!privateIP(host) || !Array.isArray(allowed) || !allowed.length) throw new Error('Укажите локальный IPv4 и разрешённые подсети.');
  const lan = new net.BlockList();
  for (const cidr of allowed) {
    const [base, prefix] = String(cidr).split('/');
    const bits = Number(prefix);
    if (!net.isIPv4(base) || cidr !== base + '/' + bits || !Number.isInteger(bits) || bits > 32 ||
        !networks.some(([network, n]) => bits >= n && contains(base, network, n))) {
      throw new Error('Разрешены только частные IPv4-подсети в формате CIDR.');
    }
    lan.addSubnet(base, bits);
  }
  return ip => net.isIPv4(ip) && lan.check(ip);
}

const loginOK = login => typeof login === 'string' && /^[a-z0-9._-]{1,48}$/.test(login);
const key = (password,salt) => derive(password,salt,32,{ N: 32768, r: 8, p: 3, maxmem: 64*1024*1024 });

async function user(db, login, password, reset = false) {
  if (!loginOK(login) || typeof password !== 'string' || password.length < 12 || password.length > 200) {
    throw new Error('Логин — латиница в нижнем регистре, цифры, точка, дефис или _. Пароль — 12–200 символов.');
  }
  const salt = randomBytes(16);
  const sql = reset ? 'UPDATE mp.users SET salt=$2,verifier=$3 WHERE login=$1'
    : 'INSERT INTO mp.users(login,salt,verifier) VALUES ($1,$2,$3)';
  const result = await db.query(sql,[login,salt,await key(password,salt)]);
  if (!result.rowCount) throw new Error('Пользователь не найден.');
}

async function deviceStatus(db, args, address) {
  const {login,password,token,name} = args;
  if (!loginOK(login) || typeof password !== 'string' || password.length > 200 ||
      typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) ||
      typeof name !== 'string' || !/^[\p{L}\p{N}._-]{1,128}$/u.test(name)) return null;
  const account = (await db.query('SELECT * FROM mp.users WHERE login=$1',[login])).rows[0];
  const check = await key(password, account?.salt ?? Buffer.alloc(16));
  if (!account?.enabled || !timingSafeEqual(account.verifier,check)) return null;
  const hash = createHash('sha256').update(token).digest('hex');
  const { rows } = await db.query(`INSERT INTO mp.devices(id,login,name,address,digest) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT(digest) DO UPDATE SET last_seen=now(),address=excluded.address
    WHERE mp.devices.login=excluded.login RETURNING id,status`, [randomUUID(),login,name,address,hash]);
  return rows[0];
}

async function audit(db,event,address=null,id=null) {
  await db.query('INSERT INTO mp.access_log(event,address,device_id) VALUES ($1,$2,$3)',[event,address,id]);
}

async function decide(pool, id, status) {
  if (!['approved','revoked'].includes(status)) throw new Error('Недопустимый статус.');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const changed = await db.query(`UPDATE mp.devices SET status=$2,changed_at=now()
      WHERE id=$1 AND (status='pending' OR ($2='revoked' AND status='approved'))`, [id,status]);
    if (!changed.rowCount) throw new Error('Проверьте ID и статус устройства.');
    await audit(db,'device_' + status,null,id);
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
}

function createServer(pool,config) {
  const allow = accessPolicy(config.host,config.allowed);
  const hits = new Map();
  let active = 0;
  const server = https.createServer({ cert: fs.readFileSync(config.cert), key: fs.readFileSync(config.key),
    minVersion:'TLSv1.2',requestTimeout:15000,headersTimeout:10000 }, async (req,res) => {
    const address = req.socket.remoteAddress;
    function send(code,obj={}) {
      res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','Connection':'close'});
      res.end(JSON.stringify(obj));
    }
    if (!allow(address)) return send(403);
    if (req.method !== 'POST' || req.url !== '/v1/connect') return send(404);
    if (req.headers['content-type'] !== 'application/json' || req.headers.origin) return send(400);
    const now = Date.now();
    for (const [ip,v] of hits) if (now >= v.until) hits.delete(ip);
    const rate = hits.get(address) ?? { count:0,until:now+60000 };
    hits.set(address,rate);
    if (++rate.count > 15 || active >= 8) return send(429);
    active++;
    try {
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) {
        raw += chunk;
        if (raw.length > 4096) return send(413);
      }
      let input;
      try { input = JSON.parse(raw); } catch { return send(400); }
      const device = await deviceStatus(pool,input ?? {},address);
      await audit(pool,device?.status ?? 'denied',address,device?.id);
      if (!device) return send(401);
      if (device.status === 'approved') device.days = await summary(pool);
      send(200,device);
    } catch (error) {
      console.error('Ошибка запроса',error.code ?? 'server');
      send(500);
    } finally { active--; }
  });
  server.on('connection', socket => { if (!allow(socket.remoteAddress)) socket.destroy(); });
  return server;
}

function poolFor(cfg) {
  if (![cfg.database,cfg.user,cfg.password].every(s => typeof s === 'string' && s.length)) {
    throw new Error('В конфигурации укажите database, user и password для PostgreSQL.');
  }
  const pool = new Pool({ host:'127.0.0.1', port:cfg.dbPort ?? 5432, database:cfg.database,
    user:cfg.user,password:cfg.password, max:8,connectionTimeoutMillis:5000 });
  pool.on('error',e=>console.error('PostgreSQL',e.code));
  return pool;
}

async function migrate(pool) {
  const role = await pool.query("SELECT 1 FROM pg_roles WHERE rolname='mp_runtime'");
  if (!role.rowCount) throw new Error('Создайте роль mp_runtime перед обновлением базы.');
  for (const file of ['schema.sql','grant-runtime.sql']) {
    const db = await pool.connect();
    try {
      const sql=fs.readFileSync(__dirname+'/'+file,'utf8');
      if(file==='schema.sql') {
        await db.query(sql.replace(/COMMIT;\s*$/, ''));
        await require('./promotions.cjs').upgrade(db);
        await db.query('COMMIT');
      } else await db.query(sql);
    }
    catch (e) { await db.query('ROLLBACK'); throw e; }
    finally { db.release(); }
  }
}

async function main() {
  const [action,arg,extra] = process.argv.slice(2);
  if (action === 'self-test') {
    const { version } = require('./package.json');
    require('./listener.cjs');
    require('./queue.cjs');
    for (const file of ['schema.sql','grant-runtime.sql','MPApiServer.xml']) fs.accessSync(__dirname+'/'+file);
    console.log(`MP API Server ${version} | Node.js ${process.versions.node} | ${process.platform} ${process.arch} | OK`);
    return;
  }
  if (!process.env.MP_SERVER_CONFIG) throw new Error('Укажите путь MP_SERVER_CONFIG.');
  const cfg = JSON.parse(fs.readFileSync(process.env.MP_SERVER_CONFIG,'utf8').replace(/^\uFEFF/,''));
  const pool = poolFor(cfg);
  try {
    if (action === 'migrate') await migrate(pool);
    else if (action === 'user') await user(pool,arg,process.env.MP_NEW_PASSWORD);
    else if (action === 'devices') console.table((await pool.query('SELECT id,login,name,address,status,last_seen FROM mp.devices ORDER BY requested_at DESC')).rows);
    else if (action === 'approve' || action === 'revoke') await decide(pool,arg,action === 'approve' ? 'approved':'revoked');
    else if (action === 'import-funnel') console.log(await importFunnel(pool,arg,extra));
    else if (action === 'check') {
      const row = (await pool.query(`SELECT current_database() AS database,
        current_setting('server_version') AS version, current_user AS role,
        has_table_privilege('mp.listener','INSERT') AND has_table_privilege('mp.listener','UPDATE') AND has_table_privilege('mp.listener','SELECT') AS listener,
        has_table_privilege('mp.users','UPDATE') AS privileged`)).rows[0];
      if (!row.listener || row.privileged) throw new Error('Проверьте права роли службы.');
      await pool.query('SELECT 1 FROM mp.devices,mp.funnel_current LIMIT 0');
      const target = await require('./listener.cjs').network(pool,cfg);
      const server = createServer(pool,{...cfg,...target});
      server.close();
      console.log(`PostgreSQL ${row.version} / ${row.database} / ${row.role} | TLS OK | ${target.host}:${target.port}`);
    }
    else if (action === 'serve') {
      await pool.query('SELECT 1 FROM mp.devices LIMIT 1');
      const stopWorker=await require('./queue.cjs').worker(pool,require('node:path').dirname(process.env.MP_SERVER_CONFIG),{onLost:()=>process.exit(1)});
      let listener;
      try {listener=await require('./listener.cjs').listen(pool,cfg);}
      catch(e) {await stopWorker();throw e;}
      await new Promise(resolve => {
        process.once('SIGINT',resolve);
        process.once('SIGTERM',resolve);
      });
      await stopWorker();
      await listener.stop();
    } else throw new Error('Команды — self-test, check, migrate, user, devices, approve, revoke, import-funnel, serve.');
  } finally { await pool.end(); }
}
module.exports = { createServer, accessPolicy, user, decide, poolFor, migrate };
if (require.main === module) main().catch(e=>{ console.error(e.message); process.exitCode=1; });

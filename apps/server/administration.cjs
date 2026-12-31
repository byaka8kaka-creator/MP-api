const os = require('node:os');
const { user, decide, migrate } = require('./server.cjs');
const { network, validateNetwork } = require('./listener.cjs');

function interfaces() {
  return Object.values(os.networkInterfaces()).flat().filter(i=>i.family==='IPv4' && !i.internal)
    .map(i=>i.address).filter(host=>{
      try { validateNetwork({ host, port:8443, allowed:[host+'/32'] }); return true; }
      catch { return false; }
    });
}

async function overview(db, cfg) {
  const first = async sql => (await db.query(sql)).rows[0];
  const info = await first(`SELECT current_database() AS name,current_setting('server_version') AS version,
    pg_size_pretty(pg_database_size(current_database())) AS size,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='mp' AND table_name='credentials' AND column_name='rejected_at') AND to_regclass('mp.api_attempts') IS NOT NULL AND to_regclass('mp.market_files') IS NOT NULL AND to_regclass('mp.queue') IS NOT NULL AND to_regclass('mp.api_runs') IS NOT NULL AND to_regclass('mp.credentials') IS NOT NULL AND to_regclass('mp.wb_versions') IS NOT NULL AND to_regclass('mp.listener') IS NOT NULL AS ready`);
  if (!info.ready) return { info };
  const users = (await db.query('SELECT login, enabled FROM mp.users ORDER BY login')).rows;
  const devices = (await db.query(`SELECT id, login, name, host(address) AS ip, status, requested_at, last_seen
    FROM mp.devices ORDER BY (status='pending') DESC,requested_at DESC`)).rows;
  const log = (await db.query(`SELECT a.happened_at,a.event,coalesce(a.subject,d.login) AS login,
    host(a.address) AS ip,d.name FROM mp.access_log a LEFT JOIN mp.devices d ON a.device_id=d.id
    ORDER BY a.id DESC LIMIT 100`)).rows;
  const listener = await first(`SELECT host(host) AS host,port,allowed,online,seen,
    seen > now() - interval '20 seconds' AS fresh FROM mp.listener`);
  const imports = await first('SELECT count(*) AS total,max(received_at) AS latest FROM mp.imports');
  const history=(await db.query(`SELECT id,source,filename,received_at,generated_at,row_count
    FROM mp.imports ORDER BY id DESC LIMIT 100`)).rows;
  const runs=(await db.query('SELECT * FROM mp.api_runs ORDER BY id DESC LIMIT 100')).rows;
  const jobs=(await db.query('SELECT * FROM mp.jobs ORDER BY name')).rows;
  const {parseJson,stringify}=require(require('./catalog.cjs').core+'/json.cjs');
  for(const job of jobs) {
    const {schedule,...source}=parseJson(job.definition);
    job.source=stringify(source,null,2);
    job.schedule=schedule;
    delete job.definition;
  }
  return { jobs, diagnostics:await diagnostics(db), ...await monitor(db), runs, catalog:await require('./catalog.cjs').catalog(db), history, info, users, devices, log, listener, imports, interfaces:interfaces(), network:await network(db,cfg) };
}

async function diagnostics(db) {
  const {rows:[pg]}=await db.query(`SELECT current_setting('listen_addresses') AS addresses,
    current_setting('port') AS port,
    count(*) FILTER(WHERE client_addr IS NOT NULL AND NOT (client_addr <<= inet '127.0.0.0/8' OR client_addr=inet '::1'))::int AS remote,
    count(*) FILTER(WHERE client_addr IS NULL AND pid<>pg_backend_pid())::int AS unknown
    FROM pg_stat_activity WHERE backend_type='client backend'`);
  pg.local=pg.addresses.split(',').every(a=>['','127.0.0.1','::1','localhost'].includes(a.trim().toLowerCase()));
  return {pg,keys:await require('./catalog.cjs').keyStatus(db)};
}
async function monitor(pool) {
  const storage=(await pool.query(`SELECT *,heartbeat>now()-interval '20 seconds' online FROM mp.storage`)).rows[0];
  const queue=(await pool.query(`SELECT id,name,state,created,started,finished,progress,slot,cancel FROM mp.queue
    ORDER BY finished IS NULL DESC, CASE WHEN finished IS NULL THEN id END, id DESC LIMIT 100`)).rows;
  const coverage=(await pool.query(`SELECT name,count(*) expected,count(*) FILTER(WHERE state='done') completed,
      count(*) FILTER(WHERE state='missed') missed FROM mp.queue WHERE slot>now()-interval '24 hours' GROUP BY job_id,name`)).rows;
  return {queue,storage,coverage};
}
async function administer(pool,cfg,action,data={}) {
  if (action==='diagnostics') return diagnostics(pool);
  if (action==='monitor') return monitor(pool);
  if (action === 'overview') return overview(pool,cfg);
  if (action === 'migrate') return migrate(pool);
  if (action === 'approve' || action === 'revoke') return decide(pool,data.id,action==='approve'?'approved':'revoked');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    let subject = data.login;
    switch (action) {
      case 'create':
      case 'reset':
        await user(db,data.login,data.password,action==='reset');
        break;
      case 'enable':
      case 'disable': {
        const updated = await db.query('UPDATE mp.users SET enabled=$2 WHERE login=$1 AND enabled<>$2',
          [data.login,action==='enable']);
        if (!updated.rowCount) throw new Error('Обновите список пользователей.');
        break;
      }
      case 'network': {
        const {host,port,allowed} = validateNetwork(data);
        if (host !== '127.0.0.1' && !interfaces().includes(host)) throw new Error('Адрес отсутствует на сервере.');
        await db.query(`INSERT INTO mp.network(host,port,allowed) VALUES ($1,$2,$3)
          ON CONFLICT(singleton) DO UPDATE SET host=excluded.host, port=excluded.port, allowed=excluded.allowed`,
        [host,port,allowed]);
        subject = [host+':'+port,...allowed].join(' ');
        break;
      }
      default: throw new Error('Действие недоступно.');
    }
    await db.query('INSERT INTO mp.access_log(event,subject) VALUES ($1,$2)',[action,subject]);
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
}
module.exports = { administer };

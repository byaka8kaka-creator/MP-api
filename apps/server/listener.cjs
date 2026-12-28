const { createServer, accessPolicy } = require('./server.cjs');

function validateNetwork({ host, port, allowed }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Проверьте порт.');
  const result = { host, port, allowed: host === '127.0.0.1' ? [] : allowed };
  accessPolicy(result.host, result.allowed);
  return result;
}

async function network(db, cfg) {
  const saved = (await db.query('SELECT host(host) AS host,port,allowed FROM mp.network')).rows[0];
  return validateNetwork(saved ?? { host:cfg.host ?? '127.0.0.1',port:cfg.port ?? 8443,allowed:cfg.allowed });
}

// Only the local administrator writes mp.network. Close the previous socket
// before rebinding so a failed change never leaves the old LAN access open.
async function listen(pool,cfg) {
  let current, server, timer, pending, stopped = false;
  function close() {
    if (!server) return;
    server.close();
    server.closeAllConnections();
    server = null;
  }
  async function report() {
    if (!current) return;
    await pool.query(`INSERT INTO mp.listener(host,port,allowed,online) VALUES ($1,$2,$3,$4)
      ON CONFLICT(singleton) DO UPDATE SET host=excluded.host,port=excluded.port,
      allowed=excluded.allowed,online=excluded.online,seen=now()`,
    [current.host,current.port,current.allowed,Boolean(server?.listening)]);
  }
  async function update() {
    const next = await network(pool,cfg);
    if (!server || JSON.stringify(current) !== JSON.stringify(next)) {
      close();
      current = next;
      try {
        server = createServer(pool,{...cfg,...next});
        await new Promise((resolve,reject) => {
          server.once('error',reject);
          server.listen(next.port,next.host,resolve);
        });
        console.log(`MP API https://${next.host}:${next.port}`);
      } catch (e) {
        close();
        console.error('Ошибка HTTPS',e.code ?? 'server');
      }
    }
    await report();
  }
  async function poll() {
    try { await update(); }
    catch (e) { close(); console.error('Проверка сети',e.code ?? 'configuration'); }
    if (!stopped) timer = setTimeout(()=>{ pending = poll(); },5000);
  }
  await poll();
  return { async stop() {
    stopped = true;
    clearTimeout(timer);
    await pending;
    close();
    await report();
  } };
}

module.exports = { listen, network, validateNetwork };

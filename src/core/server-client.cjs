const https = require('node:https');
const tls = require('node:tls');
const dns = require('node:dns');
const net = require('node:net');
const { hostname } = require('node:os');
const { randomBytes } = require('node:crypto');
const { InputError } = require('./json.cjs');

const lan = new net.BlockList();
lan.addAddress('127.0.0.1');
lan.addSubnet('10.0.0.0',8);
lan.addSubnet('172.16.0.0',12);
lan.addSubnet('192.168.0.0',16);

async function connectServer(store, vault, user, { address, login, password }) {
  let url;
  try { url = new URL(address); } catch { throw new InputError('Проверьте адрес сервера.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new InputError('Укажите HTTPS-адрес сервера без пути и параметров.');
  }
  const ip = await dns.promises.lookup(url.hostname, { family:4 }).catch(() => null);
  if (!ip || !lan.check(ip.address)) throw new InputError('Нужен адрес сервера в локальной сети.');
  const setting = 'serverDevice:' + JSON.stringify([user.id,url.origin,login]);
  const saved = store.setting(setting);
  const token = saved ? vault.decrypt(saved) : randomBytes(32).toString('hex');
  if (!saved) store.saveSetting(setting, vault.encrypt(token));
  return new Promise((resolve,reject) => {
    const fail = message => reject(new InputError(message));
    const req = https.request(new URL('/v1/connect',url), {
      method:'POST', headers:{ 'Content-Type':'application/json' }, family:4, agent:false,
      lookup:(_host,_options,done)=>done(null,ip.address,4),
      ca:tls.getCACertificates?.('system'), minVersion:'TLSv1.2', rejectUnauthorized:true,
      signal:AbortSignal.timeout(15000),
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        raw += chunk;
        if (raw.length > 200000) req.destroy(new Error('size'));
      });
      res.on('error',()=>fail('Получен неполный ответ.'));
      res.on('end',()=>{
        if (res.statusCode === 401) return fail('Проверьте серверный логин и пароль.');
        if (res.statusCode === 429) return fail('Повторите подключение через минуту.');
        try {
          const info = JSON.parse(raw);
          if (res.statusCode === 200 && ['pending','approved','revoked'].includes(info.status)) return resolve(info);
        } catch { /* Отображаем только известные ошибки протокола. */ }
        fail('Проверьте версию и состояние MP API Server.');
      });
    });
    req.on('error',()=>fail('Проверьте сеть, адрес сервера и доверие к сертификату HTTPS.'));
    req.end(JSON.stringify({login,password,token,name:hostname()}));
  });
}
module.exports = { connectServer };

const Excel = require('exceljs');
const { readFile } = require('node:fs/promises');
const { basename } = require('node:path');
const { createHash } = require('node:crypto');
const { parseRows, persist } = require('./funnel.cjs');

const stock = 'nmId|chrtId|warehouseId|Название склада|Регион|Страна|cargoType|Количество';
const formats = {
  wb: stock+'|inWayToClient|inWayFromClient',
  fbs: stock,
  prices:'nmID|vendorCode|sizes',
  ads:'ID кампании|Артикул WB|Дата|Зона показов|Тип конверсии|Валюта|Просмотры|Клики|CTR|CPC|Расходы|Добавления в корзину|Заказы|CR|Заказано товаров, шт.|Сумма заказов|Отмены|Средняя позиция'
};
const names = {funnel:'Воронка',ads:'Реклама',prices:'Цены',wb:'Остатки WB',fbs:'Остатки FBS'};
const integer = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => integer(n) && n>0;
const numeric = n => Number.isFinite(n) && n>=0;
const text = s => typeof s==='string' && s.trim().length>0;
function parseReport(sheet,source) {
  if (source==='funnel') return parseRows(sheet);
  const fields=formats[source].split('|');
  const header=sheet.getRow(1).values.slice(1);
  if (header.length!==fields.length || fields.some(k=>!header.includes(k)))
    throw Error('Заголовки не соответствуют типу отчёта.');
  const rows=new Map();
  sheet.eachRow((row,i)=>{
    if (i===1) return;
    const values=fields.map(k=>row.getCell(header.indexOf(k)+1).value);
    const check=ok=>{ if (!ok) throw Error('Строка '+i+'. Проверьте поля и дубли ключа.'); };
    check(values.every(v=>v==null || ['number','string'].includes(typeof v)));
    const [a,b,c,d,e,f]=values;
    function put(id,key,payload,day=null) {
      check(positive(id));
      const dimensions=JSON.stringify(key);
      const identity=JSON.stringify([day,id,key]);
      const item={day,nm_id:id,dimensions,payload};
      check(!rows.has(identity) || JSON.stringify(rows.get(identity))===JSON.stringify(item));
      rows.set(identity,item);
    }
    if (source==='ads') {
      check(positive(a) && /^\d{4}-\d\d-\d\d$/.test(c) && Number.isFinite(Date.parse(c)) &&
        new Date(c).toISOString().slice(0,10)===c && [d,e,f].every(text) && values.slice(6,17).every(numeric) && (values[17]==null || numeric(values[17])));
      put(b,[a,d,e,f],Object.fromEntries(fields.map((k,j)=>[k,values[j]])),c);
    } else if (source==='prices') {
      let sizes;
      try { sizes=JSON.parse(c); } catch { check(false); }
      check((text(b)||positive(b)) && Array.isArray(sizes) && sizes.length);
      for (const size of sizes) {
        check(positive(size?.sizeID) && numeric(size.discountedPrice));
        put(a,[size.sizeID],{vendorCode:String(b),size});
      }
    } else {
      check(positive(b) && Number.isSafeInteger(c) && text(d) && values.slice(7).every(integer));
      put(a,[b,c,values[6]],Object.fromEntries(fields.map((k,j)=>[k,values[j]])));
    }
  });
  if (!rows.size) throw Error('Нет строк для загрузки.');
  return [...rows.values()];
}
async function prepare(file,source,generated) {
  if (source!=='auto' && !Object.hasOwn(names,source)) throw Error('Выберите источник.');
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+-]\d\d:\d\d)$/.test(generated) ||
    !Number.isFinite(Date.parse(generated)) || Date.parse(generated)>Date.now() ||
    new Date(generated.slice(0,10)).toISOString().slice(0,10)!==generated.slice(0,10))
    throw Error('Укажите корректное время формирования с часовым поясом.');
  const bytes=await readFile(file);
  const book=new Excel.Workbook();
  await book.xlsx.load(bytes);
  if (book.worksheets.length!==1) throw Error('Нужен один лист.');
  if(source==='auto') {
    const header=book.worksheets[0].getRow(1).values.slice(1);
    source=Object.keys(formats).find(k=>{
      const fields=formats[k].split('|');
      return header.length===fields.length&&fields.every(f=>header.includes(f));
    });
    if(!source&&header.includes('Статистика (JSON)')) source='funnel';
    if(!source) throw Error('Заголовки не соответствуют известным отчётам WB.');
  }
  const rows=parseReport(book.worksheets[0],source);
  const days=[...new Set(rows.map(r=>r.day).filter(Boolean))].sort();
  const quantity=['wb','fbs'].includes(source)?rows.reduce((n,r)=>n+r.payload['Количество'],0):null;
  return {source,generated,rows,filename:basename(file),checksum:createHash('sha256').update(bytes).digest('hex'),
    details:[names[source],basename(file),generated,'Строк '+rows.length,'Карточек '+new Set(rows.map(r=>r.nm_id)).size,
      days.length?'Дней '+days.length+' ('+days[0]+' … '+days.at(-1)+')':null,quantity===null?null:'Остаток '+quantity+' шт.'].filter(Boolean).join('\n')};
}
module.exports={prepare,persist,names,formats,parseReport};

// A missing day is unknown, even when both adjacent days have zero orders.
async function coverage(pool) {
  return (await pool.query(`WITH observed AS (
    SELECT 'funnel' AS source,day FROM mp.funnel_versions GROUP BY day
    UNION ALL SELECT source,day FROM mp.wb_versions GROUP BY source,day
  ), limits AS (SELECT min(day) lo,max(day) hi FROM observed),
  missing AS (
    SELECT s, d::date AS dt, d::date-row_number() OVER (PARTITION BY s ORDER BY d)::int AS grp
    FROM limits CROSS JOIN generate_series(lo::timestamp,hi::timestamp,'1 day') d
    CROSS JOIN unnest(ARRAY['funnel','ads','prices','wb','fbs']) s
    LEFT JOIN observed ON source=s AND day=d::date WHERE day IS NULL
  )
  SELECT s, min(dt)::text AS start,max(dt)::text AS finish,count(*) AS days
    FROM missing GROUP BY s,grp ORDER BY s,start`)).rows;
}
module.exports.coverage=coverage;

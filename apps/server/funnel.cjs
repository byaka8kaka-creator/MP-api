const Excel = require('exceljs');
const { readFile } = require('node:fs/promises');
const { createHash } = require('node:crypto');

function parseRows(sheet) {
  const columns = ['Артикул WB', 'Артикул продавца', 'Название', 'Бренд', 'Статистика (JSON)'];
  const header = sheet.getRow(1).values;
  const indexes = columns.map(label => header.indexOf(label));
  if (indexes.includes(-1)) throw new Error('Проверьте заголовки исходной воронки WB.');
  const rows = new Map();
  sheet.eachRow((row, i) => {
    if (i === 1) return;
    const [id, sku, title, brand, raw] = indexes.map(n => row.getCell(n).value);
    const invalid = () => { throw new Error(`Строка ${i}. Проверьте карточку и однодневный selected.`); };
    if (!/^[1-9]\d*$/.test(String(id)) || (typeof id === 'number' && !Number.isSafeInteger(id)) ||
        !['number','string'].includes(typeof sku) || !String(sku).trim() ||
        ![title, brand].every(s => s == null || typeof s === 'string')) invalid();
    let metrics;
    try { metrics = JSON.parse(raw).selected; } catch { invalid(); }
    const day = metrics?.period?.start;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day !== metrics.period.end ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day ||
        !['orderCount','buyoutCount','cancelCount'].every(k => Number.isSafeInteger(metrics[k]) && metrics[k] >= 0)) invalid();
    const key = day + '/' + id;
    const item = { day, nm_id: String(id), sku: String(sku), title: title ?? '', brand: brand ?? '', metrics };
    if (rows.has(key) && JSON.stringify(rows.get(key)) !== JSON.stringify(item)) invalid();
    rows.set(key, item);
  });
  if (!rows.size) throw new Error('Нет строк для загрузки.');
  return [...rows.values()];
}

async function importFunnel(pool, file, generated) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+-]\d\d:\d\d)$/.test(generated) ||
      !Number.isFinite(Date.parse(generated)) || Date.parse(generated) > Date.now() ||
      new Date(generated.slice(0,10)).toISOString().slice(0,10) !== generated.slice(0,10)) {
    throw new Error('Укажите время создания файла с часовым поясом, например 2026-12-28T13:41:22+03:00.');
  }
  const bytes = await readFile(file);
  const book = new Excel.Workbook();
  await book.xlsx.load(bytes);
  if (book.worksheets.length !== 1) throw new Error('Ожидается исходная книга с одним листом.');
  const rows = parseRows(book.worksheets[0]);
  return persist(pool,{source:'funnel',generated,rows,filename:require('node:path').basename(file),
    checksum:createHash('sha256').update(bytes).digest('hex')});
}

async function persist(pool,{source,generated,rows,filename,checksum},beforeCommit) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(209022,8)');
    const result = await db.query(`INSERT INTO mp.imports(generated_at,checksum,row_count,source,filename)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [generated,checksum,rows.length,source,filename]);
    if (!result.rowCount) {
      await db.query('ROLLBACK');
      return { duplicate: true };
    }
    const added = source!=='funnel' ? await db.query(`INSERT INTO mp.wb_versions
      (source,day,nm_id,dimensions,generated_at,import_id,payload)
      SELECT $4,coalesce(day,($2::timestamptz AT TIME ZONE 'Europe/Moscow')::date),nm_id,dimensions,$2,$3,payload
      FROM jsonb_to_recordset($1) AS r(day date,nm_id bigint,dimensions text,payload jsonb)
      ON CONFLICT DO NOTHING`,[JSON.stringify(rows),generated,result.rows[0].id,source]) : await db.query(`INSERT INTO mp.funnel_versions(day,nm_id,generated_at,import_id,sku,title,brand,metrics)
      SELECT day,nm_id,$2,$3,sku,title,brand,metrics FROM jsonb_to_recordset($1)
      AS r(day date,nm_id bigint,sku text,title text,brand text,metrics jsonb)
      ON CONFLICT DO NOTHING`, [JSON.stringify(rows), generated, result.rows[0].id]);
    if (added.rowCount !== rows.length) throw new Error('Есть строки с тем же временем в другой книге. Импорт отменён, сверьте версии.');
    if (beforeCommit) await beforeCommit(db,added.rowCount,result.rows[0].id);
    await db.query('COMMIT');
    return { versions: added.rowCount };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}

async function summary(db) {
  const { rows } = await db.query(`WITH days AS (
    SELECT day, count(*)::int AS products, sum((metrics->>'orderCount')::bigint) AS orders,
      sum((metrics->>'buyoutCount')::bigint) AS buyouts, sum((metrics->>'cancelCount')::bigint) AS cancellations,
      count(DISTINCT generated_at)::int AS versions
    FROM mp.funnel_current GROUP BY day
  ), limits AS (SELECT min(day) lo,max(day) hi FROM days)
  SELECT to_char(d,'YYYY-MM-DD') AS date, products,orders,buyouts,cancellations,versions
    FROM limits CROSS JOIN LATERAL generate_series(greatest(lo,hi-365)::timestamp,hi::timestamp,'1 day') d
    LEFT JOIN days ON days.day=d::date ORDER BY d DESC`);
  return rows;
}
module.exports = { parseRows, importFunnel, summary, persist };

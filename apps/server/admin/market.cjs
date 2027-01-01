const Excel=require('exceljs');
const fs=require('node:fs/promises');
const {basename}=require('node:path');
const {createHash}=require('node:crypto');

const edits=require('./edits.cjs');
const {Invalid}=edits;
const promos=require('../promotions.cjs');
function check(ok,msg) {if(!ok)throw new Invalid(msg);}
function cell(row,i) {
  const x=row.getCell(i).value;
  if(x==null||typeof x!=='object')return x;
  if(x.richText)return x.richText.map(t=>t.text).join('');
  if(x.text)return x.text;
  const v=x.result??x;
  return v?.error||typeof v==='object'?null:v;
}
const tidy=v=>String(v??'').trim().replace(/\s+/g,' ');
const norm=v=>tidy(v).toLowerCase().replace(/ё/g,'е');
const positive=v=>Number.isFinite(v)&&v>0?v:null;
function iso(year,month,day) {
  const d=new Date(Date.UTC(year,month-1,day));
  check(d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day,
    'Некорректная дата '+day+'.'+month+'.'+year);
  return d.toISOString().slice(0,10);
}
function reportStamp(name) {
  const m=name.match(/(?:^|\D)(20\d\d)[_.-](\d\d)[_.-](\d\d)(?:[ _-](\d\d)[-:]?(\d\d)[-:]?(\d\d))?(?!\d)/);
  if(!m)return '';
  return m.slice(1,4).join('-')+'T'+(m[4]?m.slice(4).join(':'):'00:00:00');
}
function priceva(book,stamp) {
  const sheet=book.worksheets.find(s=>norm(s.name)==='отчет');
  check(sheet,'Не найден лист «Отчёт».');
  check(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(stamp)&&Number.isFinite(Date.parse(stamp+'Z'))&&
    new Date(stamp+'Z').toISOString().slice(0,19)===stamp,'Проверьте время фиксации.');
  const header=sheet.getRow(1),fields=sheet.getRow(2);
  check(norm(cell(header,1))==='код'&&norm(cell(header,6)).includes('ррц'),'Проверьте заголовки «Код» и «РРЦ».');
  const columns=[];
  for(let i=7;i<=header.cellCount;i++) {
    if(norm(cell(fields,i))!=='цена'){
      check(norm(cell(fields,i))==='%'||!tidy(cell(header,i)),'Проверьте заголовок цены в столбце '+i);
      continue;
    }
    const raw=tidy(cell(header,i)), comma=raw.indexOf(',');
    check(comma>0&&raw.slice(comma+1).trim(),'Не определён продавец в столбце '+i);
    const host=norm(raw.slice(0,comma)).replace(/^www\./,'');
    const platform=({'wildberries.ru':'WB','ozon.ru':'Ozon','market.yandex.ru':'Яндекс Маркет'})[host]||host;
    columns.push({i,platform,seller:raw.slice(comma+1).trim()});
  }
  check(columns.length,'Нет столбцов с ценами продавцов.');
  const products=new Map(),prices=new Map();
  let unpriced=0,invalid=0;
  sheet.eachRow((row,line)=>{
    if(line<3)return;
    const sku=tidy(cell(row,1));
    if(!sku&&!columns.some(c=>cell(row,c.i)!=null))return;
    check(sku,'Нет кода в строке '+line);
    const rrp=positive(cell(row,6));
    const product={sku,rrp,barcode:tidy(cell(row,4)),brand:tidy(cell(row,2)),title:tidy(cell(row,5))};
    check(!products.has(sku)||JSON.stringify(products.get(sku))===JSON.stringify(product),'Разные данные товара '+sku);
    products.set(sku,product);
    for(const {i,platform,seller} of columns) {
      const price=cell(row,i);
      if(price==null||price==='')continue;
      if(!positive(price)){invalid++;continue;}
      const key=JSON.stringify([sku,platform,seller]);
      check(!prices.has(key)||prices.get(key).price===price,'Разные цены одного продавца, строка '+line);
      prices.set(key,{sku,platform,seller,price});
    }
  });
  const offers=[...prices.values()];
  check(products.size,'Нет товаров в отчёте.');
  const violations=offers.filter(o=>{
    const ref=products.get(o.sku).rrp;
    if(!ref)unpriced++;
    return ref&&o.price<ref;
  });
  const warnings=[];
  if(invalid)warnings.push('Пропущено некорректных или нулевых цен · '+invalid);
  if(unpriced)warnings.push('Цен без корректной РРЦ · '+unpriced);
  return {kind:'priceva',scope:stamp,products:[...products.values()],offers,
    summary:{items:products.size,rows:offers.length,violations:violations.length,warnings}};
}

function period(text,year,month) {
  const m=tidy(text).match(/^(\d{1,2})(?:[.,](\d{1,2}))?\s*[-–—]\s*(\d{1,2})(?:[.,](\d{1,2}))?\.?$/);
  if(!m||!(m[4]||m[2]||month))return null;
  const a=Number(m[2]||m[4]||month),b=Number(m[4]||m[2]||month);
  const starts=iso(year,a,+m[1]),ends=iso(year+Number(b<a),b,+m[3]);
  check(starts<=ends,'Неверный период '+text);
  return {starts,ends};
}
function scopeOf(text) {
  const all=/все|всё/.test(text);
  const scope=[];
  if(all||/вб|wb|wildberries/.test(text))scope.push('WB');
  if((all||/озон|ozon/.test(text))&&!/кроме озон/.test(text))scope.push('Ozon');
  if(all||/яндекс|(?:^|[^а-я])ям(?:$|[^а-я])/.test(text))scope.push('Яндекс Маркет');
  return scope;
}
function calendar(book,year) {
  check(Number.isInteger(year)&&year>=2000&&year<=2099,'Проверьте год календаря.');
  const terms=[],events=[],warnings=[],sheets=[],seen=new Set();
  let section=null;
  const grouped=book.worksheets.some(s=>/^свод\s*20\d\d/.test(norm(s.name)));
  for(const sheet of book.worksheets) {
    const title=tidy(sheet.name);
    const group=norm(title).match(/^свод\s*(20\d\d)/);
    if(group){section=+group[1];continue;}
    if(grouped&&section!==year)continue;
    const range=period(title,year);
    if(!range)continue;
    let header,fields;
    for(let i=1;i<=Math.min(sheet.rowCount,10);i++) {
      const r=sheet.getRow(i);
      const h=Array.from({length:r.cellCount+1},(_,j)=>j?norm(cell(r,j)):'');
      if(h.some(v=>v.includes('скидка на согласование'))){header=r;fields=h;break;}
    }
    check(header,'Не распознаны заголовки на листе '+title);
    const discount=fields.findIndex(v=>v.includes('скидка на согласование'));
    const price=fields.findIndex(v=>v.includes('акционная цена'));
    const mrc=fields.findIndex(v=>v.includes('мрц для мп'));
    check(discount>1&&mrc>1,'Нет скидки или МРЦ МП на листе '+title);
    const month=Number(range.starts.slice(5,7));
    const columns=[];
    for(let j=2;j<discount;j++) {
      const p=period(fields[j],year,month);
      if(p)columns.push({j,...p});
    }
    if(!columns.length&&fields.includes('вес')&&!fields[fields.indexOf('вес')+1]){
      columns.push({...range,j:fields.indexOf('вес')+1});
      warnings.push(title+' · период взят только из названия листа.');
    }
    check(columns.length,'Нет периода в шапке '+title);
    if(price<0)warnings.push(title+' · нет колонки «Акционная цена». Другие цены вместо неё не подставлялись.');
    const first=columns[0];
    const split=columns.length>1&&first.ends<columns[1].starts;
    const headerStart=first.starts,headerEnd=split?columns.at(-1).ends:first.ends;
    if(first.starts!==range.starts||(!split&&first.ends!==range.ends)||(split&&columns.at(-1).ends!==range.ends))
      warnings.push(title+' · заголовок '+columns.map(c=>fields[c.j]).join(', ')+' отличается. Использован максимальный период.');
    if(!split)Object.assign(first,range);
    else {first.starts=range.starts;columns.at(-1).ends=range.ends;}
    if(!fields[first.j+1]||fields[first.j+1]==='1') columns.push({...range,j:first.j+1});
    const before=terms.length,previous=events.length;
    let unknown=0,missing=0;
    sheet.eachRow((r,line)=>{
      if(line<=header.number)return;
      const sku=tidy(cell(r,1));
      if(!/^\d{5,}/.test(sku))return;
      const raw=cell(r,discount);
      const cut=Number.isFinite(raw)&&raw>=0&&raw<=1?raw:null;
      const buyer_min=price>0?positive(cell(r,price)):null,market_min=positive(cell(r,mrc));
      const notes=[];
      const key={sheet:title,line};
      const identity=title+'|'+sku;
      if(seen.has(identity))warnings.push(title+' · повтор артикула '+sku+', строка '+line);
      seen.add(identity);
      const markers=columns.map(c=>({...c,label:tidy(cell(r,c.j))})).filter(c=>c.label&&c.label!=='-'&&c.label!=='0');
      const labels=new Set();
      function add(p,platform,kind,label,uncertain=false) {
        const starts=p.starts<range.starts?range.starts:p.starts,ends=p.ends>range.ends?range.ends:p.ends;
        if(starts>ends){notes.push('Период вне листа · '+label);return;}
        const id=[starts,ends,platform,kind].join('/');
        if(labels.has(id))return;
        labels.add(id);
        events.push({...key,starts,ends,platform,kind,label,uncertain});
      }
      for(const m of markers) {
        const label=m.label,text=norm(label);
        notes.push(label);
        if(/отключено|выведен|^\d+(?:[.,]\d+)?$/.test(text))continue;
        const hammer=text.includes('хаммер');
        const kind=text.includes('осг')?'ОСГ':text.includes('распродаж')?'Распродажа':'Акция';
        const scope=scopeOf(text);
        if(hammer) {
          const dates=text.match(/\d{1,2}(?:[.,]\d{1,2})?\s*[-–—]\s*\d{1,2}(?:[.,]\d{1,2})?/);
          let p=m,uncertain=false;
          if(dates) {
            try {p=period(dates[0],year,month);}
            catch {uncertain=true;}
          }
          if(/озон/.test(text)&&!text.includes('все'))uncertain=true;
          add(p,uncertain?'Уточнить':'WB','Хаммер',label,uncertain);
          if(!text.includes('все'))continue;
        }
        if(!scope.length) add(m,'Уточнить',kind,label,true);
        else for(const platform of scope)add(m,platform,kind,label);
      }
      if(!labels.size&&cut>0) add(range,'Уточнить','Акция','Скидка без площадки',true);
      if([...labels].some(v=>v.includes('Уточнить')))unknown++;
      if(labels.size&&(!buyer_min||!market_min))missing++;
      terms.push({...key,...range,sku,discount:cut,buyer_min,market_min,notes});
    });
    check(terms.length>before,'Не найдены артикулы на листе '+title);
    if(unknown)warnings.push(title+' · уточнить площадку или даты у строк · '+unknown);
    if(missing)warnings.push(title+' · неполные цены в строках акций · '+missing);
    sheets.push({title,...range,headerStart,headerEnd,products:terms.length-before,events:events.length-previous});
  }
  check(sheets.length,'Нет листов выбранного года. Проверьте год и названия периодов.');
  return {kind:'calendar',scope:String(year),terms,events,summary:{sheets,items:terms.length,rows:events.length,
    unknown:events.filter(e=>e.uncertain).length,warnings}};
}

async function readFile(file,kind,scope) {
  const bytes=await fs.readFile(file);
  const checksum=createHash('sha256').update(bytes).digest('hex');
  const book=new Excel.Workbook();
  await book.xlsx.load(bytes);
  const parsed=kind==='calendar'?calendar(book,Number(scope)):priceva(book,scope);
  return {...parsed,filename:basename(file),checksum};
}
async function version(pool,item) {
  const {kind,scope,checksum}=item;
  const {rows}=await pool.query('SELECT id,active,checksum=$3 same FROM mp.market_files WHERE kind=$1 AND scope=$2 AND (active OR checksum=$3)',[kind,scope,checksum]);
  return {current:rows.find(r=>r.active)?.id,duplicate:rows.find(r=>r.same)?.id};
}
async function insert(pool,item,expected,choices) {
  const db=await pool.connect();
  const {kind,scope,checksum,filename,summary}=item;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(209022,9)');
    const {current,duplicate}=await version(db,item);
    check(!duplicate&&expected===current,'Список изменился. Повторите проверку.');
    if(current) await db.query('UPDATE mp.market_files SET active=false WHERE id=$1',[current]);
    const id=(await db.query(`INSERT INTO mp.market_files(kind,scope,filename,checksum,summary)
      VALUES($1,$2,$3,$4,$5) RETURNING id`,[kind,scope,filename,checksum,summary])).rows[0].id;
    if(kind==='calendar') {
      await db.query(`INSERT INTO mp.promo_terms
        SELECT $1,sheet,line,sku,starts,ends,discount,buyer_min,market_min,notes
        FROM jsonb_to_recordset($2) x(sheet text,line int,sku text,starts date,ends date,discount numeric,
          buyer_min numeric,market_min numeric,notes jsonb)`,[id,JSON.stringify(item.terms)]);
      await db.query(`INSERT INTO mp.promo_events
        SELECT $1,sheet,line,starts,ends,platform,kind,label,uncertain
        FROM jsonb_to_recordset($2) x(sheet text,line int,starts date,ends date,platform text,kind text,label text,uncertain boolean)`,
        [id,JSON.stringify(item.events)]);
      await promos.store(db,id,item.cards);
      if(current)await edits.carry(db,current,id,item,choices);
    } else {
      await db.query(`INSERT INTO mp.priceva_products
        SELECT $1,sku,$3::timestamp AT TIME ZONE 'Europe/Moscow',rrp,barcode,brand,title
        FROM jsonb_to_recordset($2) x(sku text,rrp numeric,barcode text,brand text,title text)`,
        [id,JSON.stringify(item.products),scope]);
      await db.query(`INSERT INTO mp.priceva_offers
        SELECT $1,sku,platform,seller,price FROM jsonb_to_recordset($2)
          x(sku text,platform text,seller text,price numeric)`,[id,JSON.stringify(item.offers)]);
    }
    await db.query('COMMIT');
    return id;
  }catch(e){await db.query('ROLLBACK');throw e;}
  finally{db.release();}
}

function selection(pool,kind,paths) {
  const pending=new Map(),seen=new Set();
  return {
    items:paths.map(file=>{
      const name=basename(file);
      return {name,scope:kind==='calendar'?name.match(/20\d\d/)?.[0]||String(new Date().getFullYear()):reportStamp(name)};
    }),
    async step(index,scope,save,choices) {
      check(Number.isInteger(index)&&paths[index],'Выберите файлы заново.');
      if(save) {
        const it=pending.get(index);
        check(it,'Сначала проверьте файл.');
        const bytes=await fs.readFile(paths[index]);
        check(createHash('sha256').update(bytes).digest('hex')===it.checksum,'Файл изменился после проверки.');
        const id=await insert(pool,it,it.current,choices);
        pending.delete(index);
        return {id,status:'saved'};
      }
      const parsed=await readFile(paths[index],kind,scope);
      if(kind==='priceva'&&!reportStamp(basename(paths[index])).slice(11).match(/[1-9]/))
        parsed.summary.warnings.push('Проверьте время фиксации. Если известен только день, 00:00 — условное время.');
      const {current,duplicate}=await version(pool,parsed);
      const {summary}=parsed;
      if(duplicate)return {status:'duplicate',detail:'Уже есть версия № '+duplicate,summary:preview(summary)};
      check(!seen.has(parsed.scope),'Два файла с одним временем. Проверьте второй отдельно.');
      seen.add(parsed.scope);
      let transfer;
      if(kind==='calendar') {
        parsed.cards=promos.cards(summary,parsed.terms,parsed.events);
        if(current) {
          const {stamp,questions,automatic}=await edits.plan(pool,current,parsed.cards);
          parsed.stamp=stamp;
          transfer={questions,automatic};
        }
      }
      pending.set(index,{...parsed,current});
      return {status:'ready',summary:preview(summary),current,transfer};
    }
  };
}
function preview(summary) {
  return summary.sheets?{...summary,sheets:promos.windows(summary),
    warnings:summary.warnings.map(w=>w.replace('Границы взяты из названия листа.','Использован максимальный период.'))}:summary;
}
async function history(pool) {
  return (await pool.query(`SELECT id,kind,filename,scope,active,summary,received_at FROM mp.market_files ORDER BY id DESC`)).rows.map(f=>({...f,summary:preview(f.summary)}));
}
async function browse(pool,{kind,sku='',page=0,mode='all',id=null,search=''}) {
  check(Number.isSafeInteger(page)&&page>=0&&page<100000,'Проверьте страницу.');
  const calendar=kind==='calendar';
  if(calendar)return (await pool.query(`SELECT id,sku,sheet,line,base,v,revision,label,active,buyer_min,market_min,
      starts::text AS original_start,ends::text AS original_end
      FROM mp.promo_details
      WHERE (CASE WHEN $1::bigint IS NULL THEN active ELSE file_id=$1 END)
        AND ($2='' OR sku=$2) AND ($3<>'review' OR v->'platforms'='[]' OR buyer_min IS NULL OR market_min IS NULL OR discount IS NULL)
        AND ($3<>'edited' OR revision>0) AND strpos(lower(label),lower($5))>0
      ORDER BY first_day DESC,sku,sheet,line,id LIMIT 51 OFFSET $4`,[id,sku.trim(),mode,page*50,search.trim()])).rows;
  const sql=
    `SELECT p.sku,p.rrp,o.platform,o.seller,o.price,f.scope,
      round(100*(p.rrp-o.price)/nullif(p.rrp,0),2) AS pct
      FROM mp.priceva_products p JOIN mp.priceva_offers o USING(file_id,sku)
      JOIN mp.market_files f ON f.id=p.file_id
      WHERE (CASE WHEN $1::bigint IS NULL THEN f.active ELSE f.id=$1 END)
        AND ($2='' OR p.sku=$2) AND ($3<>'below' OR o.price<p.rrp)
      ORDER BY p.observed_at DESC,p.sku,o.platform,o.seller,p.file_id`;
  return (await pool.query(sql+' LIMIT 51 OFFSET $4',[id,sku.trim(),mode,page*50])).rows;
}
async function restore(pool,id,previous) {
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(209022,9)');
    const {rowCount}=await db.query(`UPDATE mp.market_files a SET active=false
      FROM mp.market_files b WHERE b.id=$1 AND NOT b.active AND a.id=$2 AND a.active
      AND a.kind=b.kind AND a.scope=b.scope`,[id,previous]);
    check(rowCount,'Обновите историю и выберите версию заново.');
    await db.query('UPDATE mp.market_files SET active=true WHERE id=$1',[id]);
    await db.query('COMMIT');
    return 'Активна версия № '+id;
  }catch(e){await db.query('ROLLBACK');throw e;}
  finally{db.release();}
}
module.exports={calendar,priceva,reportStamp,selection,history,browse,restore,Invalid};

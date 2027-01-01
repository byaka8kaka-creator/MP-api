const {userInfo}=require('node:os');
const {isDeepStrictEqual:same}=require('node:util');
class Invalid extends Error {}
function check(ok,msg) {if(!ok)throw new Invalid(msg);}
const platforms=['WB','Ozon','Яндекс Маркет'];
const keys=['first','last','kind','discount','market_min','buyer_min','auto','platforms','actual'];
const author=()=>[process.env.USERDOMAIN,userInfo().username].filter(Boolean).join('\\');

function validate(v) {
  const validDate=d=>typeof d==='string'&&/^20\d\d-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().startsWith(d);
  check(validDate(v.first)&&validDate(v.last)&&v.first<=v.last&&Date.parse(v.last)-Date.parse(v.first)<=365*86400000,
    'Проверьте границы периода. Максимум 366 дней.');
  check(['Акция','Распродажа','ОСГ','Хаммер'].includes(v.kind),'Проверьте тип акции.');
  check(v.discount===null||(Number.isFinite(v.discount)&&v.discount>=0&&v.discount<=100),'Скидка должна быть от 0 до 100%.');
  for(const n of [v.buyer_min,v.market_min])check(n===null||(Number.isFinite(n)&&n>0&&n<=1e12),'Цена должна быть положительной.');
  check(typeof v.auto==='boolean'&&Array.isArray(v.platforms)&&new Set(v.platforms).size===v.platforms.length&&
    v.platforms.every(p=>platforms.includes(p)&&(v.kind!=='Хаммер'||p==='WB')),'Проверьте площадки. Хаммер доступен только на WB.');
  check(v.actual&&typeof v.actual==='object'&&!Array.isArray(v.actual)&&Object.entries(v.actual).every(
    ([p,s])=>v.platforms.includes(p)&&['unknown','yes','no'].includes(s)),'Статус можно задать только для выбранных площадок.');
}
function merge(row,changes) {
  check(changes&&Object.keys(changes).length&&Object.keys(changes).every(k=>keys.includes(k)),'Выберите поля для изменения.');
  const v={...row.v,...changes};
  if(changes.actual) {
    check(typeof changes.actual==='object'&&!Array.isArray(changes.actual),'Проверьте статус.');
    v.actual={...row.v.actual,...changes.actual};
  }
  if(changes.platforms&&Array.isArray(v.platforms)) {
    v.actual=Object.fromEntries(Object.entries(v.actual).filter(([p])=>v.platforms.includes(p)||Object.hasOwn(changes.actual||{},p)));
  }
  validate(v);
  return Object.fromEntries(keys.filter(k=>!same(v[k],row.base[k])).map(k=>[k,v[k]]));
}
async function audit(pool,id) {
  return (await pool.query(`SELECT id,patch,edited_at,author,note,origin FROM mp.promo_edits
    WHERE card_id=$1 ORDER BY id DESC`,[id])).rows;
}
async function edit(pool,{items,changes,restore,note=''}) {
  check(Array.isArray(items)&&items.length>0&&items.length<=500,'Выберите от 1 до 500 записей.');
  check(typeof note==='string'&&note.length<=1000,'Максимум 1000 символов в комментарии.');
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(209022,9)');
    const {rows}=await db.query('SELECT id,revision,base,v,patch FROM mp.promo_details WHERE active AND id=ANY($1::bigint[])',[items.map(i=>i.id)]);
    const expected=new Map(items.map(i=>[i.id,i.revision]));
    check(rows.length===items.length&&rows.every(r=>expected.get(r.id)===r.revision),'Запись или календарь изменились. Обновите список.');
    const values=[];
    for(const row of rows) {
      let patch,origin=null;
      if(restore!==undefined) {
        check(items.length===1,'Выберите одну запись.');
        patch={};
        if(restore!=='0') {
          const prior=(await audit(db,row.id)).find(h=>h.id===restore);
          check(prior,'Редакция не найдена.');
          patch=prior.patch;origin=prior.id;
        }
      } else patch=merge(row,changes);
      if(!same(row.patch,patch))values.push({card_id:row.id,patch,origin});
    }
    check(values.length,'Нет изменений для сохранения.');
    const comment=restore!==undefined?(restore==='0'?'Возврат к исходным данным':'Возврат к правке № '+restore):note.trim();
    await db.query(`INSERT INTO mp.promo_edits(card_id,patch,origin,author,note)
      SELECT card_id,patch,origin,$2,$3 FROM jsonb_to_recordset($1) x(card_id bigint,patch jsonb,origin bigint)`,
      [JSON.stringify(values),author(),comment]);
    await db.query('COMMIT');
    return values.length;
  }catch(e){await db.query('ROLLBACK');throw e;}
  finally{db.release();}
}

// Never match by row number. Reordering Excel rows should preserve unambiguous corrections.
async function plan(db,current,cards) {
  const previous=(await db.query(`SELECT id,sku,sheet,line,label,base,patch,revision FROM mp.promo_details WHERE file_id=$1`,[current])).rows;
  const stamp=previous.reduce((a,r)=>BigInt(r.revision)>BigInt(a)?r.revision:a,'0');
  const match=(a,b)=>a.sku===b.sku&&a.sheet===b.sheet&&a.label===b.label&&same(a.base,b.base);
  const transfers=[];
  const reserved=new Set();
  for(const row of previous.filter(r=>Object.keys(r.patch).length)) {
    const exact=cards.flatMap((c,i)=>match(c,row)?[i]:[]);
    if(exact.length===1&&previous.filter(c=>match(c,row)).length===1)reserved.add(exact[0]);
    else exact.length=0;
    transfers.push({row,slot:exact[0]});
  }
  const questions=transfers.filter(t=>t.slot===undefined).map(({row})=>({
    revision:row.revision,sku:row.sku,sheet:row.sheet,line:row.line,label:row.label,patch:row.patch,
    options:cards.flatMap((c,i)=>c.sku===row.sku&&!reserved.has(i)?
      [{slot:i,sheet:c.sheet,line:c.line,label:c.label,base:c.base}]:[])
  }));
  return {stamp,transfers,questions,automatic:reserved.size};
}
async function carry(db,current,id,item,choices) {
  const {stamp,transfers,questions}=await plan(db,current,item.cards);
  check(stamp===item.stamp,'Правки изменились после проверки. Проверьте книгу заново.');
  const used=new Set();
  for(const {row,slot} of transfers) {
    const target=slot??choices?.[row.revision];
    if(target==='skip')continue;
    check(slot!==undefined||questions.find(q=>q.revision===row.revision).options.some(o=>o.slot===target),
      'Подтвердите перенос каждой спорной правки или оставьте её в архиве.');
    check(!used.has(target),'Две правки для одной строки. Уточните перенос.');
    used.add(target);
    const base=item.cards[target].base;
    validate({...base,...row.patch});
    await db.query(`INSERT INTO mp.promo_edits(card_id,patch,origin,author,note)
      SELECT id,$3,$4,$5,$6 FROM mp.promo_cards WHERE file_id=$1 AND slot=$2`,
      [id,target,row.patch,row.revision,author(),'Перенос из версии № '+current+', правка № '+row.revision]);
  }
}
module.exports={Invalid,edit,audit,plan,carry};

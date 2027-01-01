// One editable condition per source line, label and subperiod. Raw Excel rows stay intact.
function windows(summary) {
  return summary.sheets.map(s=>{
    let {starts,ends}=s;
    const prefix=s.title+' · заголовок ';
    const warning=summary.warnings.find(w=>w.startsWith(prefix));
    // 0.9 stored the differing header in the preview, including abbreviated second intervals.
    if(s.headerStart&&s.headerEnd) {
      if(s.headerStart<starts)starts=s.headerStart;
      if(s.headerEnd>ends)ends=s.headerEnd;
    } else if(warning) {
      const header=warning.slice(prefix.length).split(' отличается.')[0];
      const dates=[...header.matchAll(/(\d{1,2})(?:[.,](\d{1,2}))?\s*[-–—]\s*(\d{1,2})(?:[.,](\d{1,2}))?/g)];
      for(const [,d,m,e,n] of dates) {
        const a=Number(m||n||s.starts.slice(5,7)),b=Number(n||m||a);
        const y=Number(s.starts.slice(0,4));
        const first=new Date(Date.UTC(y,a-1,+d)).toISOString().slice(0,10);
        const last=new Date(Date.UTC(y+Number(b<a),b-1,+e)).toISOString().slice(0,10);
        if(first<starts)starts=first;
        if(last>ends)ends=last;
      }
    }
    return {...s,starts,ends,originalStart:s.starts,originalEnd:s.ends};
  });
}
function cards(summary,terms,events) {
  const ranges=new Map(windows(summary).map(s=>[s.title,s]));
  const key=t=>JSON.stringify([t.sheet,t.line]);
  const prices=new Map(terms.map(t=>[key(t),t]));
  const grouped=new Map();
  for(const e of events) {
    const {sheet,line,kind,label,starts,ends}=e;
    const id=JSON.stringify([sheet,line,kind,label,starts,ends]);
    if(!grouped.has(id)) {
      const {sku,discount,buyer_min,market_min}=prices.get(key(e));
      const w=ranges.get(sheet);
      const explicit=kind==='Хаммер'&&/\d\s*[-–—]\s*\d/.test(label);
      const first=!explicit&&starts===w.originalStart?w.starts:starts;
      const last=!explicit&&ends===w.originalEnd?w.ends:ends;
      const base={first,last,kind,platforms:[],actual:{},discount:discount==null?null:Number((discount*100).toFixed(8)),
        buyer_min,market_min,auto:buyer_min==null};
      grouped.set(id,{sheet,line,sku,label,starts,ends,base});
    }
    if(!e.uncertain)grouped.get(id).base.platforms.push(e.platform);
  }
  for(const c of grouped.values())c.base.platforms.sort();
  return [...grouped.values()];
}
async function store(db,file,rows) {
  await db.query(`INSERT INTO mp.promo_cards(file_id,slot,sheet,line,sku,label,starts,ends,base)
    SELECT $1,slot,sheet,line,sku,label,starts,ends,base
    FROM jsonb_to_recordset($2) x(slot int,sheet text,line int,sku text,label text,starts date,ends date,base jsonb)`,
    [file,JSON.stringify(rows.map((r,slot)=>({...r,slot})))]);
}
async function upgrade(db) {
  await db.query('SELECT pg_advisory_xact_lock(209022,9)');
  const files=await db.query(`SELECT id,summary FROM mp.market_files f WHERE kind='calendar'
    AND NOT EXISTS (SELECT FROM mp.promo_cards WHERE file_id=f.id)
    AND EXISTS (SELECT FROM mp.promo_events WHERE file_id=f.id)`);
  for(const f of files.rows) {
    const terms=await db.query('SELECT sheet,line,sku,discount::float8,buyer_min::float8,market_min::float8 FROM mp.promo_terms WHERE file_id=$1',[f.id]);
    const events=await db.query('SELECT sheet,line,starts::text,ends::text,kind,label,platform,uncertain FROM mp.promo_events WHERE file_id=$1',[f.id]);
    await store(db,f.id,cards(f.summary,terms.rows,events.rows));
  }
}
module.exports={cards,windows,store,upgrade};

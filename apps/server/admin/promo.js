const markets=['WB','Ozon','Яндекс Маркет'];
const participation={unknown:'Неизвестно',yes:'Подтверждена',no:'Не проводилась'};
const conditionFields={first:'Начало',last:'Окончание',kind:'Тип',discount:'Скидка, %',
  buyer_min:'Акционная цена',market_min:'МРЦ МП',auto:'Расчёт цены',platforms:'План',actual:'Участие'};
function promoSelect(options,value) {
  const box=el('select',Object.entries(options).map(([v,t])=>Object.assign(el('option',t),{value:v})));
  box.value=value;
  return box;
}
function describePromo(values) {
  return Object.entries(values).map(([k,v])=>{
    if(k==='actual')v=Object.entries(v).map(([p,s])=>p+' · '+participation[s]).join(', ');
    if(k==='platforms')v=v.join(', ');
    if(k==='auto')v=v?'по МРЦ':'вручную';
    return conditionFields[k]+' '+(v==null||v===''?'—':v);
  }).join(' · ');
}
function promoTransfers(f) {
  if(!f.transfer||f.status!=='ready')return null;
  const {automatic,questions}=f.transfer;
  if(!automatic&&!questions.length)return null;
  f.choices??={};
  return el('div',styled('b','state','Автоматический перенос правок · '+automatic),
    questions.length?styled('p','urgent','Подтвердите перенос спорных правок · '+questions.length):null,
    ...questions.map(q=>{
      const choice=promoSelect({'':'Выберите строку…',skip:'Оставить в архиве',
        ...Object.fromEntries(q.options.map(o=>[o.slot,o.sheet+' · стр. '+o.line+' · '+o.label+' · '+o.base.first+' — '+o.base.last+' · '+o.base.platforms.join(', ')]))},
        f.choices[q.revision]??'');
      const detail=el('small');
      choice.onchange=()=>{
        const option=q.options.find(o=>String(o.slot)===choice.value);
        f.choices[q.revision]=option?.slot??choice.value;
        detail.textContent=option?describePromo(option.base):'';
      };
      return el('label',q.sku+' · '+q.sheet+' · стр. '+q.line+' · '+q.label,el('small',describePromo(q.patch)),choice,detail);
    }));
}
function promoDialog(title) {
  const box=styled('dialog','promo');
  const error=styled('p','error');
  const close=button('Закрыть',()=>box.close());
  box.append(styled('div','row sticky',el('h2',title),close));
  box.onclose=()=>box.remove();
  document.body.append(box);
  async function save(rows,data,done) {
    if(close.disabled)return;
    close.disabled=true;
    box.oncancel=e=>e.preventDefault();
    try {
      const items=rows.map(({id,revision})=>({id,revision}));
      const reply=await window.panel.invoke('market.edit',{items,...data});
      if(reply.error){error.textContent=reply.error;error.scrollIntoView({block:'nearest'});return;}
      box.close();
      done(reply.result);
    } finally {close.disabled=false;box.oncancel=null;}
  }
  return {box,error,save};
}
async function promoAudit(row,done) {
  const {box,error,save}=promoDialog('История · '+row.sku+' · '+row.sheet+' · строка '+row.line);
  const list=el('div','Чтение истории…');
  box.append(list,error);
  box.showModal();
  const {result,error:problem}=await window.panel.invoke('market.audit',{id:row.id});
  if(problem){list.textContent=problem;return;}
  function version(id,title,info,comment) {
    const restore=button('Вернуть',()=>{
      restore.hidden=true;
      const ask=styled('div','row',el('b','Восстановить эту редакцию?'),
        button('Отмена',()=>{ask.remove();restore.hidden=false;}),
        button('Подтвердить',()=>save([row],{restore:id},done),'primary'));
      restore.after(ask);
    });
    return el('article',styled('div','row',el('strong',title),id===row.revision?styled('span','state','Текущая'):row.active?restore:null),
      el('p',describePromo(info)),el('small',comment));
  }
  list.replaceChildren(version('0','Без ручных правок · '+row.label,row.base,'Период исходной записи '+row.original_start+' — '+row.original_end),
    ...result.map(h=>version(h.id,'№ '+h.id+' · '+time(h.edited_at)+' · '+h.author,{...row.base,...h.patch},h.note)));
}
function promoEdit(rows,done) {
  const single=rows.length===1;
  const row=rows[0],v=row.v;
  const {box,error,save}=promoDialog(single?'Изменить акцию · '+row.sku:'Изменить акции · '+rows.length);
  const form=el('form');
  const controls={},flags={};
  function control(k,input) {
    controls[k]=input;
    const flag=flags[k]=field('checkbox','',{checked:single,hidden:single});
    input.disabled=!single;
    flag.onchange=update;
    return el('label',el('span',flag,' '+conditionFields[k]),input);
  }
  const dates=['first','last'].map(k=>control(k,field('date',single?v[k]:'',{required:true})));
  const kind=control('kind',promoSelect({'Акция':'Акция','Распродажа':'Распродажа','ОСГ':'ОСГ','Хаммер':'Хаммер'},single?v.kind:'Акция'));
  const numbers=['discount','market_min','buyer_min'].map(k=>control(k,
    field('number',single?v[k]??'':'',{min:k==='discount'?0:0.01,max:k==='discount'?100:1e12,step:'any',placeholder:'Нет данных'})));
  const auto=promoSelect(single?{on:'По МРЦ и скидке',off:'Вручную'}:
    {keep:'Не менять',on:'По МРЦ и скидке',off:'Вручную'},single?(v.auto?'on':'off'):'keep');
  const estimate=el('small');
  const platformFlag=field('checkbox','',{checked:single,hidden:single});
  const plan={},status={};
  const platforms=markets.map(p=>{
    plan[p]=field('checkbox','',{checked:single&&v.platforms.includes(p)});
    status[p]=promoSelect(single?participation:{keep:'Не менять',...participation},single?v.actual[p]||'unknown':'keep');
    plan[p].onchange=update;
    return el('div',el('label',el('span',plan[p],' '+p)),status[p]);
  });
  const note=field('text','',{maxLength:1000,placeholder:'Например, участие подтверждено менеджером'});
  const matches=rows.map(r=>{
    const percentages=[...r.label.matchAll(/(?<![\d.,])(\d{1,3}(?:[.,]\d+)?)\s*%/g)];
    return percentages.length===1?percentages[0][1].replace(',','.'):null;
  });
  const suggest=matches[0]&&matches.every(s=>s===matches[0])&&Number(matches[0])<=100?
    button('Подставить '+matches[0]+'% из текста',()=>{
      flags.discount.checked=true;controls.discount.value=matches[0];update();
    }):null;
  function update() {
    for(const [k,c] of Object.entries(controls))c.disabled=!flags[k].checked;
    if(auto.value==='on') {
      controls.buyer_min.disabled=true;
      if(single)controls.buyer_min.value='';
    }
    if(!single&&flags.buyer_min.checked&&auto.value==='keep')auto.value='off';
    if(!single)flags.buyer_min.disabled=auto.value==='on';
    const price=controls.market_min.valueAsNumber,discount=controls.discount.valueAsNumber;
    estimate.textContent=auto.value==='on'?(single&&price>0&&discount>=0&&discount<100?
      'Расчётная цена · '+(Math.floor(price*(100-discount)/100+1e-8)||'—')+' ₽':
      'Расчёт для каждого товара с округлением вниз. Без МРЦ или скидки цена останется пустой.'):'';
    for(const p of markets) {
      plan[p].disabled=!platformFlag.checked;
      status[p].disabled=platformFlag.checked&&!plan[p].checked;
    }
  }
  auto.onchange=platformFlag.onchange=controls.discount.oninput=controls.market_min.oninput=update;
  if(single)auto.onchange=()=>{
    if(auto.value==='off')controls.buyer_min.value=row.buyer_min??'';
    update();
  };
  const submit=el('button',single?'Сохранить':'Применить к выбранным ('+rows.length+')');
  submit.className='primary';
  form.append(single?el('p',row.sheet+' · строка '+row.line+' · '+row.label):
    el('details',el('summary','Выбранные записи · '+rows.length),...rows.map(r=>el('small',r.sku+' · '+r.v.first+' — '+r.v.last+' · '+r.label))),
    styled('div','promoFields',...dates,kind,...numbers),
    styled('div','row',el('label','Расчёт цены',auto),suggest,estimate),
    styled('div','row',el('label',el('span',platformFlag,' '+(single?'План и фактическое участие':'Заменить список плановых площадок'))),
      button('Запланировать на всех',()=>{
        platformFlag.checked=true;
        for(const p of markets)plan[p].checked=true;
        update();
      })),
    styled('div','promoFields',platforms),
    el('small','Отметьте плановые площадки. Статус участия укажите отдельно для каждой. Снятие площадки удаляет её статус из текущей редакции.'),
    el('label','Комментарий',note),styled('div','promoSave',error,submit));
  if(!single)box.append(styled('p','pending','Отметьте изменяемые поля. Пустое числовое поле с отметкой очистит значение. Статус применяется ко всем выбранным записям.'));
  if(rows.some(r=>!r.v.platforms.length))box.append(el('small','Уточните плановые площадки. Даже при плане «Все» фактическое участие может различаться.'));
  box.append(form);
  update();
  form.onsubmit=async e=>{
    e.preventDefault();
    const changes={};
    for(const [k,c] of Object.entries(controls))if(!c.disabled) {
      const value=c.type==='number'?(c.value===''?null:c.valueAsNumber):c.value;
      if(!single||value!==v[k])changes[k]=value;
    }
    if(auto.value!=='keep'&&(!single||v.auto!==(auto.value==='on')))changes.auto=auto.value==='on';
    if(!single&&Object.hasOwn(changes,'buyer_min'))changes.auto=false;
    if(platformFlag.checked) {
      const selected=markets.filter(p=>plan[p].checked).sort();
      if(!single||selected.join()!==[...v.platforms].sort().join())changes.platforms=selected;
    }
    const actual={};
    for(const p of markets)if(!status[p].disabled&&status[p].value!=='keep'&&(!single||status[p].value!==(v.actual[p]||'unknown')))actual[p]=status[p].value;
    if(Object.keys(actual).length)changes.actual=actual;
    await save(rows,{changes,note:note.value},done);
  };
  box.showModal();
}
function browsePromos(file) {
  const sku=field('text','',{placeholder:'Полный артикул'}),search=field('search','',{placeholder:'Текст из Excel, например 70%'});
  const review=field('checkbox',''),edited=field('checkbox','');
  const table=el('div'),status=el('small'),message=styled('span','state');
  const selected=new Map();
  let index=0,request=0;
  const prev=button('Назад',()=>load(index-1)),next=button('Далее',()=>load(index+1));
  const bulk=button('Изменить выбранные',()=>promoEdit([...selected.values()],done),'primary');
  function done(count) {
    selected.clear();message.textContent='Изменено записей · '+count;
    load(index);
  }
  function find(){selected.clear();message.textContent='';load(0);}
  async function load(n) {
    const token=++request;
    prev.disabled=next.disabled=bulk.disabled=true;
    const {result,error}=await window.panel.invoke('market.browse',{kind:'calendar',id:file?.id,page:n,sku:sku.value,
      search:search.value,mode:review.checked?'review':edited.checked?'edited':'all'});
    if(token!==request)return;
    if(error){table.replaceChildren(styled('p','error',error));return;}
    if(!result.length&&n>0)return load(n-1);
    index=n;prev.disabled=!n;next.disabled=result.length<=50;
    status.textContent='Страница '+(n+1);
    const rows=result.slice(0,50);
    const all=field('checkbox','',{title:'Выбрать страницу'});
    const boxes=rows.map(r=>field('checkbox','',{checked:selected.has(r.id),disabled:!r.active,title:'Выбрать '+r.sku}));
    function sync() {
      all.checked=boxes.length>0&&boxes.every(c=>c.checked);
      all.indeterminate=!all.checked&&boxes.some(c=>c.checked);
      all.disabled=!rows[0]?.active;
      bulk.textContent='Изменить выбранные · '+selected.size;
      bulk.disabled=!selected.size||selected.size>500;
      if(selected.size>500)message.textContent='Максимум 500 записей';
    }
    function choose(i){const r=rows[i];if(boxes[i].checked)selected.set(r.id,r);else selected.delete(r.id);}
    boxes.forEach((b,i)=>b.onchange=()=>{choose(i);sync();});
    all.onchange=()=>{boxes.forEach((b,i)=>{b.checked=all.checked;choose(i);});sync();};
    sync();
    const num=x=>x==null?'—':Number(x).toLocaleString('ru-RU',{maximumFractionDigits:4});
    table.replaceChildren(grid([el('span',all,' Артикул'),'Период','План и участие','Условие','Скидка, %','Цена / МРЦ','Действия'],rows.map((r,i)=>{
      const v=r.v;
      return [el('div',boxes[i],' '+r.sku,el('small',r.sheet+' · стр. '+r.line)),
        el('div',v.first,el('br'),v.last),
        v.platforms.length?el('div',...v.platforms.map(p=>el('div',p,el('small',participation[v.actual[p]||'unknown'])))):styled('span','pending','Уточнить'),
        el('div',v.kind,el('small',r.label)),num(v.discount),
        el('div',num(r.buyer_min),v.auto?el('small',r.buyer_min==null?'Нет данных для расчёта':'Расчёт'):null,el('small','МРЦ '+num(r.market_min))),
        el('div',r.active?button('Изменить',()=>promoEdit([r],done)):null,button('История',()=>promoAudit(r,done),r.revision!=='0'?'state':''))];
    })));
    $('dialog').scrollTop=0;
  }
  review.onchange=()=>{edited.checked=false;find();};
  edited.onchange=()=>{review.checked=false;find();};
  sku.onkeydown=search.onkeydown=e=>{if(e.key==='Enter')find();};
  view('Акции · '+(file?'версия № '+file.id:'актуальные версии'),
    styled('div','row promoSearch',sku,search,button('Найти',find)),
    styled('div','row',el('label',el('span',review,' Уточнить площадку, даты или цены')),
      el('label',el('span',edited,' С историей правок')),message),
    styled('div','row promoBar',bulk,prev,status,next),table);
  load(0);
}

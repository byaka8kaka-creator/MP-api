function marketSummary(s) {
  if(!s)return '—';
  const lines=s.sheets?[s.sheets.length+' периодов · '+s.items+' строк товаров',
    s.rows+' отметок по площадкам · уточнить '+s.unknown]:
    [s.items+' товаров · '+s.rows+' цен','Ниже РРЦ · '+s.violations];
  return el('div',...lines.map(t=>el('div',t)),s.warnings.length?
    el('details',el('summary','Замечания · '+s.warnings.length),...s.warnings.map(t=>el('p',t))):null,
    s.sheets?el('details',el('summary','Периоды'),...s.sheets.map(r=>
      el('small',r.starts+' — '+r.ends+' · '+r.products+' строк · '+r.events+' отметок'))):null);
}
async function marketImport(kind) {
  if(busy)return;
  const {result:files,error}=await window.panel.invoke('market.choose',{kind});
  if(!files)return notice(error||'',!!error);
  const cal=kind==='calendar';
  const dialog=$('dialog');
  const message=el('p',cal?'Год относится к началу периода. Для многолетней книги каждый год загружается отдельно.':
    'Время фиксации по Москве берётся из названия файла. Если оно неизвестно, уточните у источника.');
  const buttons=styled('div','row');
  const list=el('div');
  const close=button('Закрыть',()=>{if(!busy)dialog.close();});
  const header=styled('div','sticky',styled('div','row',el('h2',cal?'Маркетинговый календарь':'Отчёты Priceva'),buttons),message);
  dialog.replaceChildren(header,list,styled('p','error'));
  dialog.addEventListener('close',()=>{window.panel.invoke('market.close');if(page===10)draw();},{once:true});
  const controls=files.map(f=>cal?field('number',f.scope,{min:2000,max:2099}):field('datetime-local',f.scope,{step:1}));
  list.append(grid(['Файл',cal?'Год':'Дата и время, МСК'],files.map((f,i)=>[f.name,controls[i]])));
  buttons.append(close,button('Проверить',()=>process(false),'primary'));
  dialog.showModal();
  async function process(write) {
    if(busy)return;
    const pending=files.flatMap((f,i)=>!write||f.status==='ready'?[i]:[]);
    let stop=false;
    const halt=button('Остановить после файла',()=>{stop=true;halt.disabled=true;});
    buttons.replaceChildren(halt);
    busy=true;
    controls.forEach(c=>c.disabled=true);
    try {
      for(const [n,index] of pending.entries()) {
        if(stop)break;
        const f=files[index];
        const value=controls[index].value;
        const scope=!cal&&value.length===16?value+':00':value;
        message.textContent=(write?'Загрузка':'Проверка')+' · '+(n+1)+' из '+pending.length+' · '+f.name;
        const response=await window.panel.invoke(write?'market.save':'market.preview',{index,scope})
          .catch(()=>({error:'Нет связи с панелью.'}));
        Object.assign(f,{scope},response.result||{status:'error',detail:response.error});
      }
    }finally{busy=false;}
    const count=status=>files.filter(f=>f.status===status).length;
    const ready=count('ready');
    const replacements=files.filter(f=>f.status==='ready'&&f.current).length;
    const loaded=files.filter(f=>f.status==='saved');
    const total=k=>loaded.reduce((sum,f)=>sum+f.summary[k],0);
    const labels={ready:'Готов',saved:'Загружен',error:'Ошибка',duplicate:'Пропущен'};
    list.replaceChildren(grid(['Файл и период','Состав','Результат'],files.map(f=>[
      el('div',f.name,el('small',f.scope)),marketSummary(f.summary),
      styled('div',f.status==='error'?'error':f.status==='saved'?'state':'',
        labels[f.status]||'Не проверен',f.id?' № '+f.id:'',
        f.detail?el('p',f.detail):null,f.status==='ready'&&f.current?styled('b','urgent',' Заменит версию № '+f.current):null)
    ])));
    message.textContent='Готово '+ready+' · загружено '+loaded.length+' · дублей '+count('duplicate')+' · ошибок '+count('error')+
      (write?' · '+(cal?'отметок ':'цен ')+total('rows')+(cal?'':' · ниже РРЦ '+total('violations')):'')+
      (replacements?' · Предыдущие версии останутся в истории. Заменяется '+(cal?'весь год.':'весь снимок за то же время.'):'');
    buttons.replaceChildren(close);
    if(ready)buttons.append(button((replacements?'Загрузить с заменой':'Загрузить')+' ('+ready+')',()=>process(true),'primary'));
    dialog.scrollTop=0;
  }
}
function marketBrowse(kind,file=null) {
  const cal=kind==='calendar';
  const sku=field('text','',{placeholder:'Артикул целиком, включая суффикс'});
  const check=field('checkbox','',{checked:!cal});
  const table=el('div',el('table'));
  const prev=button('Назад',()=>load(index-1)),next=button('Далее',()=>load(index+1));
  const status=el('small');
  let index=0,request=0;
  async function load(n) {
    const current=++request;
    prev.disabled=next.disabled=true;
    const mode=check.checked?(cal?'review':'below'):'all';
    const {result,error}=await window.panel.invoke('market.browse',{kind,id:file?.id,mode,sku:sku.value,page:n});
    if(current!==request)return;
    if(error){table.replaceChildren(el('p',error));return;}
    index=n;
    prev.disabled=index===0;
    next.disabled=result.length<=50;
    status.textContent='Страница '+(n+1);
    const num=v=>v==null?'—':Number(v).toLocaleString('ru-RU',{maximumFractionDigits:2});
    const rows=result.slice(0,50);
    table.replaceChildren(cal?
      grid(['Артикул','Период','Площадка','Условие','Скидка, %','Акционная цена','МРЦ МП'],rows.map(r=>[
        el('div',r.sku,el('small',r.sheet+' · строка '+r.line)),r.first+' — '+r.last,r.platform,
        el('div',r.kind,el('small',r.label)),r.discount==null?'—':num(r.discount*100),num(r.buyer_min),num(r.market_min)])):
      grid(['Артикул','Фиксация, МСК','Площадка','Продавец','РРЦ','Цена','Ниже РРЦ, %'],rows.map(r=>[
        r.sku,r.scope.replace('T',' '),r.platform,r.seller,num(r.rrp),num(r.price),num(r.pct)])));
  }
  check.onchange=()=>load(0);
  sku.onkeydown=e=>{if(e.key==='Enter')load(0);};
  view((cal?'Акции':'Цены продавцов')+(file?' · версия № '+file.id:' · актуальные версии'),
    sku,styled('div','row',el('label',el('span',check,cal?' Уточнить площадку, даты или цены':' Только ниже РРЦ')),
      button('Найти',()=>load(0),'primary'),prev,status,next),table);
  load(0);
}
function marketing() {
  const history=el('section',el('p','Чтение истории…'));
  window.panel.invoke('market.history').then(({result,error})=>{
    if(error)return history.replaceChildren(el('p',error));
    const rows=result.map(f=>{
      const current=result.find(a=>a.active&&a.kind===f.kind&&a.scope===f.scope);
      const restore=current&&!f.active?button('Вернуть',()=>ask('Вернуть версию № '+f.id+'?',
        el('p',f.filename+' станет активной вместо версии № '+current.id+'. Обе версии останутся в истории.'),
        'Вернуть',()=>run('market.restore',{id:f.id,previous:current.id}))):null;
      return [el('div','№ '+f.id+' · '+f.scope.replace('T',' '),el('small',time(f.received_at)),el('small',f.filename)),
        marketSummary(f.summary),styled('span',f.active?'state':'',f.active?'Активна':'Архив'),
        el('div',button('Строки',()=>marketBrowse(f.kind,f)),restore)];
    });
    history.replaceChildren(el('h2','История импорта'),grid(['Период и файл','Состав','Версия','Действия'],rows));
  });
  const panel=(name,note,kind,pick)=>el('section',el('h2',name),el('p',note),
    styled('div','row',button(pick,()=>marketImport(kind),'primary'),button('Посмотреть данные',()=>marketBrowse(kind))));
  return [panel('Маркетинговый календарь','Одна книга XLSX за выбранный год. Акционная цена — согласованный минимум для покупателя. МРЦ МП действует вне акций.','calendar','Выбрать календарь'),
    panel('Демпинг конкурентов','Выберите один или несколько отчётов Priceva в формате XLSX. Дата отчёта показывает момент обнаружения цены. Начало снижения неизвестно.','priceva','Выбрать отчёты'),history];
}

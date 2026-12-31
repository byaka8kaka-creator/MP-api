const $ = selector => document.querySelector(selector);
const pages = ['Состояние сервера','Пользователи','Устройства','Доступ по сети','Журнал доступа','Загрузки WB','Подключения API','Шаблоны запросов','Журнал API','Выгрузки','Акции и демпинг'];
const labels = {
  pending:'Заявка', approved:'Доступ разрешён', revoked:'Доступ отозван', denied:'Вход отклонён',
  device_approved:'Устройство подтверждено', device_revoked:'Отзыв или отказ',
  create:'Создание пользователя', reset:'Смена пароля', disable:'Блокировка', enable:'Разблокировка', network:'Настройки сети',
};
let state, page = 0, busy = false;
function el(tag,...children) {
  const node = document.createElement(tag);
  node.append(...children.flat().filter(c=>c!==null && c!==undefined));
  return node;
}
function styled(tag,cls,...kids) {
  const node = el(tag,...kids);
  node.className = cls;
  return node;
}
function button(label,fn,cls='') {
  const node = styled('button',cls,label);
  node.type = 'button';
  node.onclick = fn;
  return node;
}
function grid(columns,rows) {
  if (!rows.length) return el('p','Записей пока нет.');
  return el('table',el('thead',el('tr',columns.map(c=>el('th',c)))),
    el('tbody',rows.map(r=>el('tr',r.map(c=>el('td',c??'—'))))));
}
function time(value) { return value ? new Date(value).toLocaleString('ru-RU') : '—'; }
function notice(message,error=false) {
  const node = $('dialog').open ? $('dialog .error') : $('#alert');
  node.textContent = message;
  node.hidden = !message;
  if (node.id) node.className = error ? 'error' : '';
}
async function run(action='overview',data={}) {
  if (busy) return;
  busy = true;
  try {
    notice('');
    if (action!=='overview') {
      const result = await window.panel.invoke(action,data);
      if (result.error) {
        if (action==='execute') {
          const updated=await window.panel.invoke('overview');
          if (updated.result) state=updated.result;
        }
        return notice(result.error,true);
      }
      $('dialog').close();
      $('dialog').replaceChildren();
      notice(typeof result.result==='string'?result.result:action==='network'?'Настройки сохранены. Через 5 секунд обновите страницу и проверьте состояние HTTPS.':'Изменения сохранены.');
    }
    const result = await window.panel.invoke('overview');
    if (result.error) throw new Error(result.error);
    state = result.result;
    if (!state.info.ready) page=0;
    draw();
  } catch (e) {
    state = null;
    $('#view').replaceChildren(el('p','Нет связи с базой данных. Нажмите «Обновить» после восстановления подключения.'));
    $('nav').replaceChildren();
    notice(e.message,true);
  } finally { busy = false; }
}
function ask(title,content,submit,fn,danger=false) {
  const save = styled('button',danger?'danger':'primary',submit);
  const cancel = button('Отмена',()=>{ if (!busy) $('dialog').close(); });
  const form = el('form',el('h2',title),content,styled('p','error'),styled('div','row',cancel,save));
  form.onsubmit = async e=>{ e.preventDefault(); save.disabled=true; try { await fn(); } finally { save.disabled=false; } };
  $('dialog').replaceChildren(form);
  $('dialog').showModal();
  cancel.focus();
}
$('dialog').oncancel=e=>{if(busy)e.preventDefault();};
$('dialog').onclose=()=>{ if (!$('dialog').open) $('dialog').replaceChildren(); };
function credential(login) {
  const name = el('input');
  name.required = true;
  name.maxLength = 48;
  name.autocomplete = 'off';
  const password = el('input');
  password.type = 'password';
  password.autocomplete = 'new-password';
  password.minLength = 12;
  password.maxLength = 200;
  password.required = true;
  ask(login?'Новый пароль для '+login:'Новый пользователь', [
    login?null:el('label','Логин',name,el('small','Строчные латинские буквы, цифры, точка, дефис или _')),
    el('label','Пароль от 12 символов',password),
    el('p','Все одобренные пользователи видят сводку одного кабинета. Смена пароля сохраняет привязки устройств.'),
  ],'Сохранить',()=>run(login?'reset':'create',{login:login??name.value.trim(),password:password.value}));
}
function users() {
  return el('section',styled('div','row',el('h2','Серверные аккаунты'),button('Добавить пользователя',()=>credential(),'primary')),
    el('p','Блокировка запрещает следующие подключения со всех устройств пользователя.'),
    grid(['Логин','Доступ','Действия'],state.users.map(u=>{
      const action = u.enabled?'Заблокировать':'Разблокировать';
      return [u.login,u.enabled?'Активен':'Заблокирован',el('div',
        button('Сменить пароль',()=>credential(u.login)),
        button(action,()=>ask(action+' пользователя?',el('p',u.login),action,
          ()=>run(u.enabled?'disable':'enable',{login:u.login}),u.enabled),u.enabled?'danger':''))];
    })));
}
function devices(pendingOnly=false) {
  const rows = state.devices.filter(d=>!pendingOnly || d.status==='pending');
  function decision(d,approve) {
    const label = approve?'Разрешить':d.status==='pending'?'Отклонить':'Отозвать';
    return button(label,()=>ask(label+' доступ?',[
      el('p',d.login+' · '+d.name+' · '+d.ip),el('p',d.id),
      el('p',approve?'Сверьте номер заявки с сотрудником по независимому каналу.':'Повторное одобрение этой заявки невозможно.'),
    ],label,()=>run(approve?'approve':'revoke',{id:d.id}),!approve),approve?'primary':'danger');
  }
  return el('section',el('h2',pendingOnly?'Ожидают подтверждения':'Заявки и компьютеры'),
    grid(['Компьютер и заявка','Логин и IP','Обращение','Статус','Действия'],rows.map(d=>[
      el('div',d.name,el('code',d.id)),el('div',d.login,el('small',d.ip)),time(d.last_seen||d.requested_at),
      styled('span',d.status==='pending'?'pending':'state',labels[d.status]),
      d.status==='revoked'?null:el('div',d.status==='pending'?decision(d,true):null,decision(d,false)),
    ])));
}
function status() {
  const live=state.listener;
  const online=live?.fresh && live.online;
  const tile=(title,v)=>el('article',el('small',title),el('b',String(v)));
  return [styled('div','stats',tile('HTTPS',online?'Работает':live?.fresh?'Ошибка':'Нет сигнала'),
    tile('Размер базы',state.info.size),tile('Новых заявок',state.devices.filter(d=>d.status==='pending').length)),
    state.diagnostics?diagnosticPanel(state.diagnostics):null,monitorNode(state),el('section',el('h2','PostgreSQL '+state.info.version),
      el('p','База '+state.info.name+' · Импортов '+state.imports.total+' · Последний импорт '+time(state.imports.latest)),
      el('p',online?'Сервер слушает '+live.host+':'+live.port+' · '+(live.allowed.join(', ')||'Только сервер'):
        'Проверьте службу, сертификат, интерфейс и порт. Состояние службы обновляется каждые 5 секунд.'),
      el('small','Последний сигнал HTTPS · '+time(live?.seen))),devices(true)];
}
function settings() {
  const {host,port,allowed}=state.network;
  const address=el('select');
  for(const ip of new Set(['127.0.0.1',...state.interfaces,host])) {
    address.add(new Option(ip==='127.0.0.1'?'Только сервер · '+ip:ip,ip));
  }
  address.value=host;
  const portInput=el('input');
  Object.assign(portInput,{type:'number',min:1,max:65535,required:true,value:port});
  const list=el('textarea');
  Object.assign(list,{rows:3,placeholder:'192.168.10.0/24',value:allowed.join('\n'),required:true});
  address.onchange=()=>{ list.disabled=address.value==='127.0.0.1'; };
  address.onchange();
  const submit=styled('button','primary','Сохранить сеть');
  const form=el('form',el('label','Интерфейс сервера',address),el('label','Порт HTTPS',portInput),
    el('label','Разрешённые частные подсети IPv4',list,el('small','По одной подсети в формате CIDR на строку.')),
    el('p','Проверьте сертификат и брандмауэр Windows. При ошибке привязки доступ по старому адресу закроется.'),
    submit);
  form.onsubmit=e=>{
    e.preventDefault();
    const data={host:address.value,port:portInput.valueAsNumber,allowed:list.disabled?[]:list.value.trim().split(/\s+/)};
    ask('Применить сетевые настройки?',el('p',data.host+':'+data.port+' · '+(data.allowed.join(', ')||'Только сервер')+
      '. Текущие соединения могут прерваться.'),'Применить',()=>run('network',data));
  };
  return el('section',el('h2','Подключение сотрудников'),form);
}
function log() {
  return el('section',el('h2','Последние 100 событий'),grid(['Время','Событие','Пользователь или сеть','Устройство','IP'],
    state.log.map(item=>[time(item.happened_at),labels[item.event]??item.event,item.login,item.name,item.ip])));
}
async function batchDialog(folder,recursive) {
  if(busy)return;
  const {result:files,error}=await window.panel.invoke('chooseBatch',{folder,recursive});
  if(!files)return notice(error||'',true);
  if(!files.length)return notice('В выбранной папке нет файлов XLSX.',true);
  const dialog=$('dialog');
  const message=el('p');
  const progress=el('progress');
  const actions=styled('div','row');
  const summary=el('div');
  const list=el('div');
  let stop=false;
  const close=button('Закрыть',()=>{if(!busy)dialog.close();});
  const cancel=button('Остановить после файла',()=>{stop=true;cancel.disabled=true;});
  const title=el('h2','Проверка XLSX');
  dialog.replaceChildren(styled('div','sticky',styled('div','row',title,actions),progress,message),summary,list,styled('p','error'));
  dialog.addEventListener('close',()=>{window.panel.invoke('endBatch');run();},{once:true});
  dialog.showModal();
  const labels={ready:'Готов',saved:'Загружен',error:'Ошибка',duplicate:'Пропущен',waiting:'Уточните дату'};
  for(const f of files) {
    if(f.error) Object.assign(f,{status:'error',detail:f.error});
    else if(!f.generated) f.status='waiting';
  }
  function details(done) {
    const groups=new Map();
    for(const f of files) {
      if(!f.source)continue;
      if(!groups.has(f.source))groups.set(f.source,{files:0,dates:[],rows:0});
      const g=groups.get(f.source);
      if(f.status!==(done?'saved':'ready'))continue;
      g.files++;
      g.rows+=f.rows;
      g.dates.push(f.start||f.generated.slice(0,10),f.end||f.generated.slice(0,10));
    }
    const rows=[...groups].filter(([,g])=>g.files).map(([key,g])=>{
      g.dates.sort();
      return [key,g.files,g.rows,g.dates[0],g.dates.at(-1)];
    });
    summary.replaceChildren(el('p','Один кабинет WB. Время формирования указано по Москве. Для снимков показаны даты формирования.'),
      rows.length?grid(['Отчёт','Файлов','Строк','С','По'],rows):'');
    const entries=files.map(f=>{
      const date=el('div',f.generated||'—');
      if(!done&&(f.status==='waiting'||f.status==='error'&&!f.error)) {
        const input=field('datetime-local',f.generated.slice(0,19),{step:1});
        input.oninput=()=>{
          f.generated=input.value?(input.value.length===16?input.value+':00':input.value)+'+03:00':'';
        };
        date.replaceChildren(input);
      }
      return [f.name,f.source,date,f.rows,styled('div',f.status==='error'?'error':f.status==='saved'?'state':'',
        labels[f.status]||'Не проверен',f.detail?el('small',f.detail):null)];
    });
    list.replaceChildren(grid(['Файл','Отчёт','Сформирован','Строк','Результат'],entries));
  }
  async function process(write) {
    if(busy)return;
    const indexes=files.flatMap((f,i)=>(write?f.status==='ready':!f.error&&f.generated&&f.status!=='ready'&&f.status!=='duplicate')?[i]:[]);
    stop=false;
    busy=true;
    cancel.disabled=false;
    title.textContent=write?'Загрузка XLSX':'Проверка XLSX';
    actions.replaceChildren(cancel);
    progress.max=indexes.length||1;
    progress.value=0;
    progress.hidden=false;
    dialog.scrollTop=0;
    list.replaceChildren();
    summary.replaceChildren();
    try {
      for(const index of indexes) {
        if(stop)break;
        const f=files[index];
        message.textContent='Обработано '+progress.value+' из '+indexes.length+' · '+f.name;
        const response=await window.panel.invoke(write?'saveFile':'checkFile',{index,generated:f.generated})
          .catch(()=>({error:'Связь с панелью потеряна. Проверьте историю импорта.'}));
        Object.assign(f,{detail:''},response.result||{status:'error',detail:response.error});
        if(f.status==='saved') f.detail='Новых '+f.added+' · обновлено '+f.updated+' · исторических '+f.older;
        progress.value++;
      }
    } finally {busy=false;}
    const count=status=>files.filter(f=>f.status===status).length;
    const total=key=>files.reduce((sum,f)=>sum+(f[key]||0),0);
    const remaining=files.length-count('saved')-count('duplicate')-count('error')-count('ready');
    const interrupted=stop&&progress.value<indexes.length;
    title.textContent=interrupted?'Остановлено':write?'Итоги импорта':'Предварительная проверка';
    message.textContent='Файлов '+files.length+' · готово к загрузке '+count('ready')+' · загружено '+count('saved')+
      ' · дублей '+count('duplicate')+' · ошибок '+count('error')+' · без проверки '+remaining+
      (write?' · новых строк '+total('added')+' · обновлено '+total('updated')+' · исторических '+total('older'):'');
    progress.hidden=true;
    actions.replaceChildren(close);
    if(!write&&files.some(f=>!f.error&&f.status!=='ready'&&f.status!=='duplicate')) actions.append(button('Проверить оставшиеся',()=>process(false)));
    if(!write&&remaining) message.append(' Для файлов без даты заполните время формирования и нажмите «Проверить оставшиеся».');
    if(count('ready')) actions.append(button((write?'Продолжить':'Загрузить')+' ('+count('ready')+')',()=>process(true),'primary'));
    details(write);
  }
  await process(false);
}

function reports() {
  const recursive=field("checkbox","",{checked:true});
  const sources={funnel:'Воронка',ads:'Реклама',prices:'Цены',wb:'Остатки WB',fbs:'Остатки FBS'};
  const select=el('select');
  for(const [key,name] of Object.entries(sources)) select.add(new Option(name,key));
  const choose=button('Выбрать XLSX',async()=>{
    if (busy) return;
    const picked=await window.panel.invoke('chooseReport');
    if (!picked.result) return notice(picked.error||'',true);
    const date=el('input');
    date.required=true;
    date.value=picked.result.generated;
    date.placeholder='2026-12-28T13:41:22+03:00';
    ask('Проверка файла WB',[el('p',picked.result.name),el('label','Отчёт',select),
      el('label','Время формирования с часовым поясом',date),
      el('p','Время из названия файла предполагает Москву (+03:00). Проверьте его перед загрузкой. При ошибке выберите файл заново.')],
      'Проверить',()=>run('report',{source:select.value,generated:date.value.trim()}));
  },'primary');
  const gaps=el('div');
  const inspect=button('Проверить пропуски',async()=>{
    inspect.disabled=true;
    try {
      const {result,error}=await window.panel.invoke('coverage');
      gaps.replaceChildren(error?el('p',error):result.length?
        grid(['Источник','С','По','Дней без строк'],result.map(r=>[sources[r.s],r.start,r.finish,r.days])):
        el('p',state.history.length?'Дней без строк не обнаружено.':'Нет загрузок.'));
    } finally { inspect.disabled=false; }
  });
  return [el('section',el('h2','Исходные отчёты одного кабинета'),
    el('p','Выбирайте исходные книги с одним листом. Перед записью проверьте сводку. Цены и остатки сохраняются на момент формирования.'),styled('div','row',choose,
      button('Выбрать несколько XLSX',()=>batchDialog(false,false)),
      button('Загрузить папку',()=>batchDialog(true,recursive.checked)),inspect),
    el('p',recursive,' Включить вложенные папки'),
    el('p','Проверка охватывает общий период от первой до последней даты данных. Для снимков используется время Москвы. Наличие строк не гарантирует полноту дня.'),gaps),
    el('section',el('h2','Последние 100 импортов'),grid(['Источник','Файл','Сформирован','Загружен','Строк'],
    state.history.map(r=>[sources[r.source],el('div',r.filename,button('Строки',()=>inspectImport(r))),time(r.generated_at),time(r.received_at),r.row_count])))];
}
function expiryControls(key) {
  const mode=el('select');
  mode.add(new Option('Срок не указан','unknown'));
  mode.add(new Option('До указанной даты','date'));
  mode.add(new Option('Бессрочный','perpetual'));
  mode.value=key?.expires?'date':key?.perpetual?'perpetual':'unknown';
  const date=field('date',key?.expires||'');
  mode.onchange=()=>{date.hidden=mode.value!=='date';date.required=!date.hidden;};
  mode.onchange();
  return {node:el('label','Срок действия',mode,date,el('small','Дата включительно, по Москве. Предупреждение появится за 7 дней.')),
    value:()=>({expires:mode.value==='date'?date.value:null,perpetual:mode.value==='perpetual'})};
}
function keyState(k) {
  const days=k.days;
  const label=k.expires?k.expires.split('-').reverse().join('.')+(days<0?' · истёк':days===0?' · последний день':' · осталось дней '+days):
    k.perpetual?'Бессрочный':'Срок не указан';
  return styled('div',k.rejected_at||days!=null&&days<=0?'error':days==null?'':days<=3?'urgent':days<=7?'pending':'state',
    label,k.rejected_at?el('div','HTTP 401 · проверьте авторизацию ('+time(k.rejected_at)+')'):null);
}
function jobNamesForKey(key) {
  const {templates}=state.catalog;
  return state.jobs.filter(job=>{
    const {entries,origin}=JSON.parse(job.source);
    const visited=new Set();
    function uses(id) {
      if(visited.has(id))return false;
      visited.add(id);
      const t=templates.find(t=>t.origin===origin&&t.id===id);
      return t&&((t.connection===key.connection_id&&t.endpoint===key.endpoint&&t.profile===key.profile)||t.dependencies.some(uses));
    }
    return entries.some(e=>uses(e.templateId));
  }).map(j=>j.name);
}
function diagnosticPanel({keys,pg}) {
  const alerts=keys.filter(k=>k.rejected_at||k.days!=null&&k.days<=7);
  const rows=list=>grid(['Подключение','Срок действия','Выгрузки'],list.map(k=>{
    const c=state.catalog.configs.find(c=>c.id===k.connection_id);
    const ep=c?.endpoints.find(e=>e.id===k.endpoint);
    const jobs=jobNamesForKey(k);
    return [el('div',c?c.name+' · '+c.account:k.connection_id,el('small',(ep?.name||k.endpoint)+' · '+k.profile)),keyState(k),
      jobs.length?el('details',el('summary','Всего '+jobs.length),el('p',jobs.join(', '))):'—'];
  }));
  const openKeys=button('Перейти к подключениям API',()=>{page=6;run();});
  const node=el('section',styled('div','row',el('h2','Состояние API-ключей'),openKeys),
    alerts.length?el('div',styled('b','urgent','Требуют проверки · '+alerts.length),rows(alerts)):null,
    keys.length?el('details',el('summary','Все ключи · '+keys.length+' · срок не указан у '+keys.filter(k=>!k.expires&&!k.perpetual).length),
      rows(keys)):el('small','Ключей пока нет.'),
    el('hr'),el('b','PostgreSQL · порт '+pg.port+' · '+(pg.addresses||'TCP отключён')),
    styled('div',pg.local&&!pg.remote?'state':'urgent',pg.local?'Сетевые интерфейсы для удалённого доступа не указаны.':
      'Проверьте listen_addresses. Указаны адреса помимо локальных.'),
    el('small','Удалённых сеансов с видимым адресом · '+pg.remote+' · без доступного адреса · '+pg.unknown+
      '. Видимость сеансов зависит от прав PostgreSQL. Брандмауэр и доступность из интернета не проверяются.'));
  node.id='diagnostics';
  return node;
}
async function refreshDiagnostics() {
  const node=$('#diagnostics');
  if(!node||busy||$('dialog').open)return;
  const {result}=await window.panel.invoke('diagnostics');
  if(!node.isConnected)return;
  if(!result) return node.replaceChildren(el('p','Не удалось обновить сведения о ключах и PostgreSQL.'));
  state.diagnostics=result;
  state.catalog.keys=result.keys;
  node.replaceWith(diagnosticPanel(result));
}
setInterval(refreshDiagnostics,60000);

function connections() {
  const {configs,keys}=state.catalog;
  const add=button('Новое подключение',()=>{
    const select=el('select');
    for (const [k,v] of Object.entries({wildberries:'Wildberries',ozon:'Ozon Seller','yandex-market':'Яндекс Маркет'}))
      select.add(new Option(v,k));
    ask('Добавить стандартные адреса',el('label','Маркетплейс',select),'Проверить',()=>run('preset',{id:select.value}));
  });
  const result=[el('section',el('h2','Рабочие подключения'),
    el('p','Для переноса существующих настроек сразу выберите пакет. Перед вводом ключа проверьте адрес и укажите срок действия, если он известен.'),
    styled('div','row',add,button('Импорт пакета JSON',()=>run('importConfig'),'primary')))];
  for (const c of configs) {
    const rows=[];
    for (const ep of c.endpoints) for (const p of c.profiles.filter(p=>p.headers.length)) {
      const ids=[c.id,ep.id,p.id];
      const saved=keys.find(k=>k.connection_id===c.id && k.endpoint===ep.id && k.profile===p.id);
      const setDate=()=>{
        const expiry=expiryControls(saved);
        ask('Срок действия API-ключа',[el('p',c.name+' · '+ep.name+' · '+p.name),expiry.node],
          'Сохранить',()=>run('setExpiry',{ids,...expiry.value()}));
      };
      const edit=()=>{
        const expiry=expiryControls();
        const fields=p.headers.map(h=>{
          const input=el('input');
          Object.assign(input,{type:'password',required:true,autocomplete:'new-password',maxLength:8192});
          return input;
        });
        ask(saved?'Заменить ключ?':'Авторизация',[
          el('p',c.name+' · '+p.name),el('code',ep.url),
          ...fields.map((input,i)=>el('label',p.headers[i].name,input,
            el('small',p.headers[i].prefix?'Без префикса '+p.headers[i].prefix:''))),expiry.node],
          'Сохранить',async()=>{
            const values=fields.map(input=>input.value);
            fields.forEach(input=>input.value='');
            await run('saveKey',{ids,values,...expiry.value()});
          });
      };
      rows.push([el('div',ep.name,el('small',ep.url)),p.name,saved?el('div',keyState(saved),el('small','Сохранён '+time(saved.changed_at))):'Нет ключа',
        el('div',button(saved?'Заменить':'Ввести ключ',edit),saved?button('Срок действия',setDate):null,saved?button('Проверить хранение',()=>run('checkKey',{ids})):null,
          saved?button('Удалить',()=>ask('Удалить ключ?',el('p',ep.url+' · '+p.name),'Удалить',()=>run('clearKey',{ids}),true)):null)]);
    }
    result.push(el('section',el('h2',c.name+' · '+c.account),
      rows.length?grid(['Адрес','Профиль','Ключ и срок','Действия'],rows):el('p',c.endpoints.map(e=>e.url).join(', '))));
  }
  return result;
}
function view(title,...items) {
  const box=$('dialog');
  box.replaceChildren(styled('div','row sticky',el('h2',title),button('Закрыть',()=>box.close())),...items);
  box.scrollTop=0;
  box.showModal();
}
async function inspectImport(r) {
  const {result,error}=await window.panel.invoke('importRows',{id:r.id,source:r.source});
  if(error) return notice(error,true);
  view('Первые 100 строк · '+r.filename,el('pre',JSON.stringify(result,null,2)));
}
async function inspectRun(id) {
  const {result,error}=await window.panel.invoke('attempts',{id});
  if(error) return notice(error,true);
  const sent=result.flatMap(r=>r.advert_ids||[]);
  const preview=el('pre');
  const summary=el('div');
  const show=async (r,auto=false)=>{
    const {result:raw,error}=await window.panel.invoke(r.archive?'archived':'sample',{id,seq:r.seq});
    preview.textContent=error||raw||'Фрагмент недоступен';
    try {
      const body=JSON.parse(raw);
      if(!r.archive) preview.textContent=JSON.stringify(body,null,2);
      if (r.path==='/adv/v1/promotion/count' && Array.isArray(body.adverts)) {
        const eligible=new Set(body.adverts.filter(g=>[7,9,11].includes(g.status))
          .flatMap(g=>g.advert_list.map(v=>String(v.advertId))));
        const actual=new Set(sent);
        const extra=[...actual].filter(x=>!eligible.has(x));
        const missing=[...eligible].filter(x=>!actual.has(x));
        summary.replaceChildren(el('p','Сверка первой страницы справочника по статусам 7, 9, 11 · допустимо '+eligible.size+
          ' · отправлено уникальных '+actual.size),
          el('p','Вне списка · '+(extra.join(', ')||'нет')),
          el('p','Не отправлены · '+(missing.join(', ')||'нет')),
          el('small','Проверяйте на завершённой полной загрузке с этим фильтром и одностраничным справочником. При тесте отправляется только первая часть.'));
      }
    } catch { /* Truncated previews remain plain text. */ }
    if(auto||!$('dialog').open) return;
    const output=el('pre',preview.textContent);
    const search=el('input');
    search.placeholder='Найти в ответе';
    const find=()=>{
      const index=output.textContent.indexOf(search.value);
      if(index<0||!search.value) return;
      const range=document.createRange();
      range.setStart(output.firstChild,index);
      range.setEnd(output.firstChild,index+search.value.length);
      const selection=window.getSelection();
      selection.removeAllRanges();selection.addRange(range);
      output.scrollTop+=range.getBoundingClientRect().top-output.getBoundingClientRect().top-50;
    };
    const close=()=>popup.close();
    const popup=el('dialog',styled('div','row sticky',el('h2','Ответ · '+r.path+' · № '+r.seq),button('Закрыть',close)),
      search,button('Найти',find),output,r.archive&&!error?button('Сохранить JSON',async()=>{
        const res=await window.panel.invoke('archived',{id,seq:r.seq,download:true});
        if(res.error) output.textContent=res.error;
      }):null);
    document.body.append(popup);
    popup.onclose=()=>popup.remove();
    popup.showModal();
  };
  view('Запуск № '+id,summary,
    result.length?grid(['Запрос','Часть / стр.','Попытка','HTTP / мс','Строк','Пауза','ID кампаний'],result.map(r=>[
      el('div',r.path,r.available?button('Ответ',()=>show(r)):el('small',({empty:'Пустой ответ',off:'Хранение отключено',failed:'Ошибка архива'})[r.archive]||'Нет ответа')),r.batch+' / '+r.page,r.attempt,
      (r.network||r.status||'—')+' / '+(r.elapsed_ms??'—'),r.received,r.retry_ms?Math.ceil(r.retry_ms/1000)+' с':'—',
      r.advert_ids?el('details',el('summary',r.advert_ids.length+' ID'),el('p',r.advert_ids.join(', '))):'—'
    ])):el('p','Подробности доступны для новых запусков 0.6.1 с HTTP-запросами.'));
  const first=result.find(r=>r.available&&r.path==='/adv/v1/promotion/count')||result.find(r=>r.available);
  if(first?.path==='/adv/v1/promotion/count') {await show(first,true); if(!summary.childNodes.length) summary.append(el('small','Сверка недоступна. Проверьте ответ справочника.'));}
}
async function editTemplate(t) {
  const {result,error}=await window.panel.invoke('revisions',{id:t.id,origin:t.origin});
  if(error||result?.[0]?.revision!==t.revision) return notice(error||'Обновите список.',true);
  const select=el('select'),editor=el('textarea');
  editor.rows=17;
  editor.spellcheck=false;
  result.forEach((v,i)=>select.add(new Option('Редакция '+v.revision+(i?'':' · текущая'),i)));
  select.onchange=()=>{editor.value=result[select.selectedIndex].config;};
  select.onchange();
  ask('Редактор · '+t.name,[el('label','Основа новой редакции',select),
    el('small','Выбор заменяет текст в редакторе. Для восстановления выберите старую версию и сохраните её как новую.'),
    el('details',el('summary','Сравнить с текущей'),el('pre',result[0].config)),
    el('label','Настройки JSON',editor)],'Проверить и сохранить',()=>run('edit',{
      origin:t.origin,id:t.id,revision:t.revision,config:editor.value
    }));
}
function launch(t) {
  const values=el('textarea');
  values.rows=6;
  values.value=t.example;
  const attempts=el('input'),delay=el('input');
  Object.assign(attempts,{type:'number',min:1,max:6,value:3,required:true});
  Object.assign(delay,{type:'number',min:1,max:600,value:20,required:true});
  const extras=(t.optional||[]).map(p=>button('+ '+p.name+' ('+p.type+')',()=>{
    if(busy) return;
    try {
      JSON.parse(values.value);
      const raw=values.value.trim();
      if(!raw.startsWith('{')||Object.hasOwn(JSON.parse(raw),p.name)) return;
      values.value=raw.slice(0,-1).trimEnd()+(Object.keys(JSON.parse(raw)).length?',':'')+'\n  '+JSON.stringify(p.name)+': null\n}';
      values.focus();
      values.select();
      values.setSelectionRange(values.value.length-6,values.value.length-2);
    } catch {notice('Сначала исправьте JSON.',true);}
  }));
  const deps=el('textarea');
  deps.rows=4;
  deps.value=JSON.stringify(Object.fromEntries(t.dependencies.map(id=>[id,{}])),null,2);
  const mode=el('select');
  mode.add(new Option('Тест первой страницы без записи','test'));
  mode.add(new Option('Полная загрузка WB в аналитику','save'));
  const connection=state.catalog.configs.find(c=>c.id===t.connection);
  ask('Запуск · '+t.name,[
    el('p',t.method+' '+connection.endpoints.find(e=>e.id===t.endpoint).url.replace(/\/$/,'')+t.path),
    el('label','Режим',mode),
    el('p','Безопасно повторять · '+(t.safe?'да':'нет, одна попытка')),
    el('details',el('summary','Повторы для безопасных запросов и справочников'),
      el('label','Попыток всего (1–6)',attempts),el('label','Пауза при 429 без подсказки API, с',delay)),
    extras.length?el('details',el('summary','Необязательные параметры'),...extras):null,
    el('label','Параметры запроса (JSON)',values),
    el('small','Заполните обязательные поля вместо null. Даты в формате ГГГГ-ММ-ДД. Относительные даты рассчитываются по времени сервера.'),
    t.dependencies.length?el('label','Параметры справочников по ID (JSON)',deps):null,
    el('p','Рабочая среда. Даже при тесте справочники загружаются полностью. После постановки в очередь панель можно закрыть. Прогресс виден в разделе «Состояние сервера».')
  ],'В очередь',()=>run('execute',{id:t.id,origin:t.origin,revision:t.revision,preview:mode.value==='test',
    maxAttempts:attempts.valueAsNumber,delaySeconds:delay.valueAsNumber,params:values.value,dependencies:deps.value}));
}
function apiLog() {
  return el('section',el('h2','Последние 100 запусков'),
    grid(['Начало','Шаблон','Запросов','Последний HTTP','Результат'],state.runs.map(r=>[
      el('div',time(r.started),r.queue_id?el('small','Очередь № '+r.queue_id):null,button('Подробнее № '+r.id,()=>inspectRun(r.id))),el('div',r.template,el('small',r.preview?'Тест':'Загрузка')),r.requests,r.status,
      el('div',r.message,r.finished?el('small',time(r.finished)):null)
    ])));
}

function templates() {
  const {configs,templates,keys}=state.catalog;
  const search=el('input');
  search.placeholder='Найти по названию, папке или пути';
  const list=el('div');
  search.oninput=()=>{
    list.replaceChildren();
    for (const c of configs) {
      const items=templates.filter(t=>t.connection===c.id &&
        [t.folder,t.name,t.path].join(' ').toLowerCase().includes(search.value.toLowerCase()));
      if (!items.length) continue;
      items.sort((a,b)=>(a.folder+a.name).localeCompare(b.folder+b.name,'ru'));
      list.append(el('section',el('h2',c.name),grid(['Шаблон','Запрос','Профиль','Состояние'],items.map(t=>{
        const ready=keys.some(k=>k.connection_id===c.id && k.endpoint===t.endpoint && k.profile===t.profile);
        return [el('div',el('small',t.folder),t.name,el('small','Редакция '+t.revision),
            el('details',el('summary','Состав'),el('p','Источник '+t.origin),el('p','ID '+t.id),
              el('p','Безопасные повторы · '+(t.safe?'да':'нет')),
              ...(t.refs||[]).map(r=>el('p',r.key+' · массив '+(r.expand||'—')+' · формат '+(r.encoding||'—')+' · фильтр '+JSON.stringify(r.filter??'нет')+' · размер части '+(r.batch??'не задан'))),
              el('p','Параметры · '+(t.parameters.join(', ')||'нет')),
              el('p','Путь к строкам · '+(t.rows||'корень')),
              t.period?.daysPerRequest?el('p','Дней на запрос · '+t.period.daysPerRequest):null)),
          el('div',t.method+' '+t.path,el('small',t.dependencies.length?'Зависит от '+t.dependencies.join(', '):'')),
          el('div',t.endpoint,el('small',t.profile??'Без профиля')),
          el('div',t.published?'Опубликован на ПК':'Черновик',el('small',!t.profile?'':ready?'Ключ записан':'Нет ключа'),button('Запуск',()=>launch(t)),button('Редакции',()=>editTemplate(t)))];
      }))));
    }
    if (!list.childElementCount) list.append(el('p','Шаблоны не найдены.'));
  };
  search.oninput();
  return [el('section',button('Импорт пакета JSON',()=>run('importConfig'),'primary'),el('label','Поиск',search)),list];
}

function draw() {
  $('h1').textContent=pages[page];
  if (!state.info.ready) {
    $('nav').replaceChildren();
    $('#view').replaceChildren(el('section',el('h2','Подготовка базы '+state.info.name),
      el('p','Для новой версии требуются таблицы управления. Убедитесь, что создана роль mp_runtime.'),
      button('Подготовить базу',()=>ask('Обновить схему?',el('p',state.info.name),'Обновить',()=>run('migrate')),'primary')));
    return;
  }
  $('nav').replaceChildren(...pages.map((title,i)=>button(title,()=>{page=i;notice('');draw();if(i===0)refreshDiagnostics();},page===i?'selected':'')));
  const render = [status,users,devices,settings,log,reports,connections,templates,apiLog,jobsView,marketing][page];
  $('#view').replaceChildren(...[render()].flat());
}
$('#refresh').onclick=()=>run();
run();

function monitorNode({storage:s,queue,coverage}) {
  const states={running:'Выполняется',queued:'В очереди',done:'Готово',failed:'Ошибка',stopped:'Остановлено',missed:'Пропущено'};
  const node=el('section',styled('div','row',el('h2','Очередь выгрузок'),
    styled('b',s.online?'state':'pending',s.online?'Служба работает':'Нет сигнала исполнителя')),
    el('small','Архив ответов · '+(s.used/1048576).toFixed(1)+' МБ из '+s.cap+' ГБ · '+s.hours+' ч'),
    s.warning?styled('p','error',s.warning):null,
    grid(['№','Задание','По плану / создано','Статус','Ход выполнения'],queue.map(q=>{
      let detail=q.progress;
      if(q.state==='running'&&detail) {
        try {
          const {label,until}=JSON.parse(detail);
          detail=label+(until?' · '+Math.max(0,Math.ceil((until-Date.now())/1000))+' с':'');
        } catch { /* plain text */ }
      }
      return [q.id,q.name,time(q.slot||q.created),el('div',states[q.state],q.finished?el('small',time(q.finished)):
        q.cancel?' · остановка':button('Остановить',()=>ask('Остановить № '+q.id+'?',el('p',q.name),'Остановить',()=>run('stop',{id:q.id}),true))),detail];
    })),
    coverage.length?el('div',el('h2','По расписанию за последние 24 часа'),
      grid(['Выгрузка','Запусков по плану','Готово','Пропущено'],coverage.map(r=>[r.name,r.expected,r.completed,r.missed]))):null);
  node.id='panelQueue';
  return node;
}
let polling=false;
setInterval(async()=>{
  const node=$('#panelQueue');
  if(!node||busy||polling||$('dialog').open)return;
  polling=true;
  try {
    const {result}=await window.panel.invoke('monitor');
    if(result&&node.isConnected) node.replaceWith(monitorNode(result));
    else if(!result) node.replaceChildren(el('p','Нет связи с базой. Нажмите «Обновить».'));
  } finally {polling=false;}
},2000);
function field(type,value,attrs={}) {
  return Object.assign(el('input'),{type,value,...attrs});
}
function storageView() {
  const s=state.storage;
  const hours=field('number',s.hours,{required:true,min:0,max:720});
  const cap=field('number',s.cap,{required:true,min:1,max:1000});
  const reserve=field('number',s.reserve,{required:true,min:0,max:1000});
  ask('Временные ответы API',[el('label','Срок в часах (0 отключает архив и удаляет ответы)',hours),
    el('label','Максимальный размер архива, ГБ',cap),el('label','Оставлять свободными, ГБ',reserve),
    el('small','При превышении лимита удаляются самые старые ответы. Данные аналитики сохраняются.')],
    'Сохранить',()=>run('storage',{hours:hours.valueAsNumber,cap:cap.valueAsNumber,reserve:reserve.valueAsNumber}));
}
function jobEditor(job) {
  const name=field('text',job?.name||'',{required:true});
  const enabled=field('checkbox','',{checked:!!job?.enabled});
  const config=el('textarea');
  config.rows=10;
  const templates=state.catalog.templates;
  const select=el('select');
  templates.forEach((t,i)=>select.add(new Option(t.name+' · '+t.path,i)));
  select.onchange=()=>{
    const t=templates[select.value];
    if(!t)return;
    name.value=t.name;
    config.value=JSON.stringify({origin:t.origin,entries:[{templateId:t.id,values:JSON.parse(t.example),
      dependencies:Object.fromEntries(t.dependencies.map(id=>[id,{}]))}]},null,2);
  };
  const list=el('div');
  const readers=new Map();
  function add(rule={time:'09:00',days:[0,1,2,3,4,5,6]}) {
    const days=['Вс','Пн','Вт','Ср','Чт','Пт','Сб'].map((_,i)=>field('checkbox','',{checked:rule.days.includes(i)}));
    const time=field('time',rule.time,{required:true});
    const step=field('number',rule.intervalMinutes||rule.intervalHours*60||'',{min:1,max:1439,placeholder:'Разово'});
    const end=field('time',rule.endTime||'');
    const period=field('number',rule.lookbackDays||'',{min:1,max:36600,placeholder:'Из JSON'});
    const box=el('fieldset',styled('div','row',['Вс','Пн','Вт','Ср','Чт','Пт','Сб'].map((d,i)=>el('label',days[i],d))),
      styled('div','row',el('label','Начало',time),el('label','Шаг, мин',step),el('label','До',end)),
      styled('div','row',el('label','Предыдущих дней по вчера включительно',period),
        button('Убрать',()=>{box.remove();readers.delete(box);})));
    readers.set(box,()=>({days:days.flatMap((d,i)=>d.checked?[i]:[]),time:time.value,
      ...(step.value?{intervalMinutes:step.valueAsNumber}:{}),...(end.value?{endTime:end.value}:{}),
      ...(period.value?{lookbackDays:period.valueAsNumber}:{})}));
    list.append(box);
  }
  if(job) {
    const schedule=job.schedule;
    config.value=job.source;
    if(schedule)[schedule].flat().forEach(add);
  } else {select.onchange();add();}
  ask(job?'Настроить выгрузку':'Новая выгрузка',[
    job?null:el('label','Шаблон запроса',select),el('label','Название',name),
    el('label','Источники и параметры (JSON)',config),
    el('small','Замените null в обязательных полях. Для вчерашней даты используйте {"daysFromRun":-1}.'),
    el('p',enabled,' Включить расписание по времени сервера'),
    el('small','Для одного запуска оставьте шаг и окончание пустыми. Для повтора раз в два часа укажите 120 минут.'),
    list,button('Добавить расписание',()=>add())],
    'Сохранить',()=>{
      try {
        const source=config.value.trim();
        const parsed=JSON.parse(source);
        if(!parsed?.entries||'schedule' in parsed) throw Error();
        const schedule=Array.from(readers.values(),get=>get());
        return run('saveJob',{id:job?.id,revision:job?.revision,name:name.value,enabled:enabled.checked,
          definition:source.slice(0,-1)+',"schedule":'+JSON.stringify(schedule)+'}'});
      } catch {notice('Проверьте JSON источников. Расписания указываются отдельно.',true);}
    });
}
function jobsView() {
  return el('section',styled('div','row',button('Импорт пакета',()=>run('importConfig')),
    button('Хранение ответов',storageView),button('Новая выгрузка',()=>state.catalog.templates.length?jobEditor():notice('Сначала импортируйте шаблоны.',true),'primary')),
    el('p','Выгрузки загружают отчёты WB в PostgreSQL. После импорта проверьте параметры и включите расписание. Ход выполнения виден в разделе «Состояние сервера».'),
    grid(['Название','Расписание','Действия'],state.jobs.map(j=>{
      const rules=j.schedule;
      return [j.name,el('div',j.enabled?'Включено':'Выключено',rules?[rules].flat().map(r=>el('small',
        r.days.map(i=>['Вс','Пн','Вт','Ср','Чт','Пт','Сб'][i]).join(', ')+' · '+r.time+
        (r.intervalMinutes||r.intervalHours?' каждые '+(r.intervalMinutes||r.intervalHours*60)+' мин до '+(r.endTime||'23:59'):''))):null),
        el('div',button('Настроить',()=>jobEditor(j)),
          button('Удалить',()=>ask('Удалить настройку выгрузки?',el('p',j.name+' · история, данные и уже поставленные задания сохранятся.'),'Удалить',()=>run('deleteJob',{id:j.id,revision:j.revision}),true)),
          button('Запуск',()=>ask('Запустить выгрузку?',el('p',j.name+' · используются даты из параметров источников.'),'В очередь',()=>run('startJob',{id:j.id}))))];
    })));
}

const $ = selector => document.querySelector(selector);
const pages = ['Состояние сервера','Пользователи','Устройства','Доступ по сети','Журнал доступа','Загрузки WB'];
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
      if (result.error) return notice(result.error,true);
      $('dialog').close();
      $('dialog').replaceChildren();
      notice(action==='report'?result.result:action==='network'?'Настройки сохранены. Через 5 секунд обновите страницу и проверьте состояние HTTPS.':'Изменения сохранены.');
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
    el('section',el('h2','PostgreSQL '+state.info.version),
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
function reports() {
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
    el('p','Выбирайте исходные книги с одним листом. Перед записью проверьте сводку. Цены и остатки сохраняются на момент формирования.'),styled('div','row',choose,inspect),
    el('p','Проверка охватывает общий период от первой до последней даты данных. Для снимков используется время Москвы. Наличие строк не гарантирует полноту дня.'),gaps),
    el('section',el('h2','Последние 100 импортов'),grid(['Источник','Файл','Сформирован','Загружен','Строк'],
    state.history.map(r=>[sources[r.source],r.filename,time(r.generated_at),time(r.received_at),r.row_count])))];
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
  $('nav').replaceChildren(...pages.map((title,i)=>button(title,()=>{page=i;notice('');draw();},page===i?'selected':'')));
  const render = [status,users,devices,settings,log,reports][page];
  $('#view').replaceChildren(...[render()].flat());
}
$('#refresh').onclick=()=>run();
run();

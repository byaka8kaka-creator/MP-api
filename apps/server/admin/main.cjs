const {app,BrowserWindow,ipcMain,dialog} = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const { poolFor } = require('../server.cjs');
const { administer } = require('../administration.cjs');

function config(file) {
  return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
}

async function open() {
  const folder = path.join(process.env.ProgramData || 'C:/ProgramData','MP-API-Server');
  const adminFile = process.env.MP_ADMIN_CONFIG || path.join(folder,'admin.local.json');
  const runtimeFile = path.join(path.dirname(adminFile),'server.json');
  const admin = config(adminFile);
  const runtime = config(runtimeFile);
  if (admin.user===runtime.user || admin.database!==runtime.database || (admin.dbPort??5432)!==(runtime.dbPort??5432)) {
    throw new Error('config');
  }
  const pool = poolFor(admin);
  const url = pathToFileURL(path.join(__dirname,'index.html')).href;
  const win = new BrowserWindow({ width:1200,height:835,minWidth:940,minHeight:640,backgroundColor:'#f3f6f5',
    webPreferences:{ preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false } });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',e=>e.preventDefault());
  let picked,active;
  win.on('close',event=>{
    if (active) {
      event.preventDefault();
      dialog.showMessageBox(win,{message:'Дождитесь окончания запроса или остановите его перед выходом.'});
    }
  });
  ipcMain.handle('admin',async (event,action,data)=>{
    if (event.sender!==win.webContents || event.senderFrame!==win.webContents.mainFrame || event.senderFrame.url!==url) return {error:'Доступ закрыт.'};
    try {
      if (action==='attempts') return {result:(await pool.query(
        'SELECT seq,path,batch,page,attempt,status,network,elapsed_ms,received,retry_ms,advert_ids,sample IS NOT NULL AS available FROM mp.api_attempts WHERE run_id=$1 ORDER BY seq',[data.id])).rows};
      if (action==='sample') return {result:(await pool.query(
        'SELECT sample FROM mp.api_attempts WHERE run_id=$1 AND seq=$2',[data.id,data.seq])).rows[0]?.sample};
      if (action==='importRows') return {result:(await pool.query(
        data.source==='funnel'?'SELECT day::text,nm_id,sku,metrics FROM mp.funnel_versions WHERE import_id=$1 ORDER BY day,nm_id LIMIT 100':
          'SELECT day::text,nm_id,payload FROM mp.wb_versions WHERE import_id=$1 ORDER BY day,nm_id,dimensions LIMIT 100',[data.id])).rows};
      if (action==='revisions') return {result:await require('../catalog.cjs').revisions(pool,data)};
      if (action==='edit') return {result:await require('../catalog.cjs').edit(pool,data,async detail=>
        (await dialog.showMessageBox(win,{type:'question',message:'Сохранить новую редакцию?',detail,
          buttons:['Отмена','Сохранить'],defaultId:0,cancelId:0})).response===1)};
      if (action==='stop') { active?.abort(); return {}; }
      if (action==='execute') {
        if (active) return {error:'Уже выполняется запрос.'};
        active=new AbortController();
        try {
          const result=await require('../execute.cjs').execute(pool,path.dirname(adminFile),data,{
            signal:active.signal,progress:message=>win.webContents.send('progress',message)
          });
          return {result};
        } finally { active=null; }
      }
      if (['checkKey','saveKey','clearKey'].includes(action)) {
        return {result:await require('../catalog.cjs').credential(pool,path.dirname(adminFile),action,data)};
      }
      if (action==='importConfig'||action==='preset') {
        const api=require('../catalog.cjs');
        let pack;
        if (action==='preset') pack=api.preset(data.id);
        else {
          const {filePaths}=await dialog.showOpenDialog(win,{properties:['openFile'],filters:[{name:'MP API',extensions:['json']}]});
          if (!filePaths.length) return {result:'Импорт отменён.'};
          if (fs.statSync(filePaths[0]).size>16*1024*1024) return {error:'Максимальный размер пакета 16 МБ.'};
          pack=api.unpack(fs.readFileSync(filePaths[0],'utf8'));
        }
        const preview=await api.plan(pool,pack);
        if (!preview.changes.length && !preview.templates.length) return {result:preview.counts};
        const confirmation=await dialog.showMessageBox(win,{type:'question',message:preview.counts,
          detail:['Только подключения и шаблоны. Изменённые версии заменят прежние. Задания не запускаются.',
            ...preview.summary.slice(0,10),preview.summary.length>10?'Ещё '+(preview.summary.length-10)+' записей':''].join('\n'),
          buttons:['Отмена','Применить'],defaultId:0,cancelId:0});
        return {result:confirmation.response?await api.commit(pool,pack,preview):'Импорт отменён.'};
      }
      if (action==='coverage') return {result:await require('../reports.cjs').coverage(pool)};
      if (action==='chooseReport') {
        const {filePaths}=await dialog.showOpenDialog(win,{properties:['openFile'],filters:[{name:'WB',extensions:['xlsx']}]});
        picked=filePaths[0];
        if (!picked) return {};
        const name=path.basename(picked);
        const match=name.match(/(\d\d)\.(\d\d)\.(\d{4}) (\d\d)-(\d\d)-(\d\d)\.xlsx$/i);
        const generated=match?match[3]+'-'+match[2]+'-'+match[1]+'T'+match.slice(4).join(':')+'+03:00':'';
        return {result:{name,generated}};
      }
      if (action==='report') {
        const file=picked;
        picked=null;
        if (!file) return {error:'Выберите файл заново.'};
        const {prepare,persist}=require('../reports.cjs');
        const report=await prepare(file,data.source,data.generated);
        const decision=await dialog.showMessageBox(win,{type:'question',message:'Загрузить данные одного кабинета WB?',
          detail:report.details,buttons:['Отмена','Загрузить'],defaultId:0,cancelId:0});
        if (!decision.response) return {result:'Загрузка отменена.'};
        const saved=await persist(pool,report);
        return {result:saved.duplicate?'Этот файл уже загружен.':'Добавлено строк версий — '+saved.versions};
      }
      const result = await administer(pool,runtime,action,data);
      return { result };
    } catch (e) {
      if (action==='edit') return {error:e.code?'Проверьте схему базы и права.':e.message.slice(0,250)};
      if (action==='execute') {
        const {InputError}=require(require('../catalog.cjs').core+'/json.cjs');
        return {error:e instanceof InputError?e.message:'Проверьте подключение к базе и журнал API.'};
      }
      const known = ['Создайте роль','Проверьте','Адрес отсутствует','Укажите локальный','Разрешены только','Обновите список','Логин —','Пользователь не найден'];
      if (known.some(prefix=>e.message.startsWith(prefix))) return {error:e.message};
      if (['checkKey','saveKey','clearKey'].includes(action)) return {error:'Проверьте значения полей, права на каталог и исходный api-master.key.'};
      if (['importConfig','preset'].includes(action)) return {error:/^(Конфликт|Нет подключений)/.test(e.message)?e.message:'Проверьте пакет MP API, зависимости шаблонов и версию базы.'};
      if (action==='report') return {error:/^(Строка |Заголовки |Укажите |Нет строк|Есть строки|Нужен |Выберите )/.test(e.message)?e.message:'Не удалось загрузить XLSX. Проверьте формат исходного файла и схему базы.'};
      if (e.code==='23505') return {error:'Такой логин уже есть.'};
      return {error:'Проверьте PostgreSQL, права администратора и схему базы. Код '+(e.code ?? 'DB')};
    }
  });
  win.on('closed',()=>{ pool.end(); app.quit(); });
  await win.loadURL(url);
}
app.whenReady().then(open).catch(()=>{
  dialog.showErrorBox('MP API Server','Проверьте доступ к admin.local.json и server.json. Нужны разные роли для одной локальной базы.');
  app.quit();
});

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
  let picked;
  ipcMain.handle('admin',async (event,action,data)=>{
    if (event.sender!==win.webContents || event.senderFrame!==win.webContents.mainFrame || event.senderFrame.url!==url) return {error:'Доступ закрыт.'};
    try {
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
      const known = ['Создайте роль','Проверьте','Адрес отсутствует','Укажите локальный','Разрешены только','Обновите список','Логин —','Пользователь не найден'];
      if (known.some(prefix=>e.message.startsWith(prefix))) return {error:e.message};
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

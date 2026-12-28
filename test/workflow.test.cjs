const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const ExcelJS = require('exceljs');
const { exportRun, logTail, previewProcessing, prune, runLog, sample, writePage } = require('../src/core/datasets.cjs');
const { calendarDate, calendarFormatter } = require('../src/core/dates.cjs');
const { parseJson, stringify } = require('../src/core/json.cjs');
const { LimitScheduler } = require('../src/core/limits.cjs');
const { batches, inputValues, requestFor, validateConnection, validateTemplate } = require('../src/core/model.cjs');
const { ProcessingFieldLists } = require('../src/core/processing-fields.cjs');
const { CLUSTERS_COLUMNS, FUNNEL_COLUMNS, FUNNEL_PATH } = require('../src/core/processings.cjs');
const { executeRun } = require('../src/core/runner.cjs');
const { DEFER_MS, latestSlot, scheduleDecision, validateSchedule } = require('../src/core/schedule.cjs');
const { scheduleTimes } = require('../src/schedule-times.js');
const { Service } = require('../src/core/service.cjs');
const { START_PASSWORD, Store } = require('../src/core/store.cjs');

async function fixture(t, handler) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-api-test-'));
  const store = new Store(root);
  const vault = { encrypt: text => Buffer.from(text).toString('base64'), decrypt: encrypted => Buffer.from(encrypted, 'base64').toString() };
  const service = new Service(store, vault);
  const admin = store.authenticate('admin', START_PASSWORD);
  const user = store.changePassword(admin.id, START_PASSWORD, 'FixturePassword!234');
  const requests = [];
  let server;
  if (handler) {
    server = http.createServer(async (req, res) => {
      try {
        const buffers = [];
        for await (const buffer of req) buffers.push(buffer);
        const request = { url: new URL(req.url, 'http://localhost'), method: req.method, headers: req.headers,
          body: Buffer.concat(buffers).toString() };
        requests.push(request);
        const result = await handler(request, requests.length);
        res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json', ...(result.headers ?? {}) });
        res.end(result.body);
      } catch {
        res.writeHead(500).end('{"detail":"Ошибка заглушки"}');
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    for (const item of store.connections()) {
      store.putConnection({ ...item, endpoints: item.endpoints.map(endpoint => ({ ...endpoint, url, sandbox: url })) });
    }
  }
  for (const connection of store.connections()) {
    const endpoint = connection.endpoints[0];
    const profile = connection.profiles[0];
    service.credentialSettings(user, {
      connectionId: connection.id, endpointId: endpoint.id, profileId: profile.id, environment: 'production',
      values: Object.fromEntries(profile.headers.map(header => [header.key, `fixture-${header.key}`])),
    }, true);
  }
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  let clock = Date.now();
  const wait = async ms => { clock += ms; };
  const limiter = new LimitScheduler({ wait, now: () => clock });
  return { store, service, user, requests,
    run: (runId, options) => executeRun(store, runId, service.credentials(runId), { limiter, wait, ...options }) };
}

function savedFile(directory, files, suffix) {
  const filename = files.find(name => name.endsWith(suffix));
  assert.ok(filename, `Ожидался файл с окончанием «${suffix}».`);
  return path.join(directory, filename);
}

async function assertWindowsExportAttributes(directory, files) {
  if (process.platform !== 'win32') return;
  const attrib = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'attrib.exe');
  const run = promisify(execFile);
  for (const file of files) {
    const filename = path.join(directory, file);
    const { stdout } = await run(attrib, [filename.length >= 260 ? path.toNamespacedPath(filename) : filename], { windowsHide: true });
    const flags = stdout.match(/^[A-Z ]+(?=[A-Za-z]:\\|\\\\)/)?.[0];
    assert.ok(flags, stdout);
    assert.equal(flags.includes('H'), file.endsWith(' — результат.json'), file);
  }
}

test('три шаблона работают через HTTP, разбивают период и список, сохраняют страницы и XLSX', async t => {
  const fx = await fixture(t, request => {
    if (request.url.pathname === '/api/v3/orders') {
      return { body: request.url.searchParams.get('next') === '0'
        ? '{"next":9223372036854775807,"orders":[{"id":9223372036854775806,"article":"FBS"}]}'
        : '{"next":0,"orders":[]}' };
    }
    if (request.url.pathname === '/v2/warehouse/list') {
      const payload = parseJson(request.body);
      return { body: payload.cursor
        ? '{"cursor":"","has_next":false,"warehouses":[{"warehouse_id":2,"name":"Второй"}]}'
        : '{"cursor":"Q+/==","has_next":true,"warehouses":[{"warehouse_id":9223372036854775805,"name":"Первый"}]}' };
    }
    return { body: request.url.searchParams.has('pageToken')
      ? '{"status":"OK","result":{"shipments":[{"status":"ERROR","id":9223372036854775804}],"paging":{}}}'
      : '{"status":"OK","result":{"shipments":[],"paging":{"nextPageToken":"Z+ /"}}}' };
  });
  const { service, store, user } = fx;
  const ids = Array.from({ length: 201 }, (_, index) => String(index + 1));
  ids[200] = '9223372036854775803';
  const job = service.saveJob(user, { name: 'Маркеты', folder: 'Сводки / Ноябрь', format: 'xlsx', entries: [
    { templateId: 'wb-orders', values: '{"dateFrom":"2026-09-01","dateTo":"2026-10-05"}' },
    { templateId: 'ozon-warehouses', values: `{"warehouse_ids":[${ids.join(',')}]}` },
    { templateId: 'yandex-shipments', values: '{"campaignId":9223372036854775802,"cancelledOrders":false,"orderIds":null}' },
  ] });
  const runId = service.createRun(user, { kind: 'job', jobId: job });
  assert.throws(() => service.createRun(user, { kind: 'job', jobId: job }), /уже выполняется/);
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.deepEqual(Object.values(run.progress.sources).map(source => source.rows), [2, 4, 1]);
  assert.equal(run.snapshot.sources[1].version, 1);
  const [wb1, wb2, wb3, wb4, oz1, oz2, oz3, oz4, ym1, ym2] = fx.requests;
  assert.equal(fx.requests.length, 10);
  assert.equal(wb1.method, 'GET');
  assert.equal(wb1.headers.authorization, 'fixture-token');
  assert.equal(wb1.url.searchParams.get('limit'), '1000');
  assert.equal(wb2.url.searchParams.get('next'), '9223372036854775807');
  assert.equal(Number(wb3.url.searchParams.get('dateFrom')) - Number(wb1.url.searchParams.get('dateTo')), 1);
  assert.equal(wb3.url.searchParams.get('next'), '0');
  assert.equal(wb4.url.searchParams.get('dateTo'), String(Date.parse('2026-10-05T23:59:59Z') / 1000));
  assert.equal(oz1.method, 'POST');
  assert.equal(oz1.headers['client-id'], 'fixture-clientId');
  assert.equal(oz1.headers['api-key'], 'fixture-key');
  assert.equal(parseJson(oz1.body).warehouse_ids.length, 200);
  assert.equal(parseJson(oz2.body).cursor, 'Q+/==');
  assert.match(oz3.body, /"warehouse_ids":\[9223372036854775803\]/);
  assert.equal(parseJson(oz3.body).cursor, undefined);
  assert.equal(parseJson(oz4.body).cursor, 'Q+/==');
  assert.equal(ym1.method, 'PUT');
  assert.match(ym1.url.pathname, /\/9223372036854775802\//);
  assert.equal(ym1.url.searchParams.get('limit'), '30');
  assert.deepEqual(JSON.parse(ym1.body), { cancelledOrders: false, orderIds: null });
  assert.equal(ym2.url.searchParams.get('pageToken'), 'Z+ /');
  assert.ok(run.progress.exportPath, run.progress.exportError);
  const workbook = new ExcelJS.Workbook();
  const files = await fs.readdir(run.progress.exportPath);
  await workbook.xlsx.readFile(path.join(run.progress.exportPath, files.find(filename => filename.endsWith('.xlsx'))));
  assert.equal(workbook.worksheets.length, 3);
  assert.equal(workbook.worksheets[0].getCell('A2').value, '9223372036854775806');
  assert.equal(workbook.worksheets[1].getCell('A2').value, '9223372036854775805');
  const split = await exportRun(store, run, 'xlsx', { rowLimit: 2 });
  assert.equal((await fs.readdir(split.path)).filter(filename => filename.endsWith('.xlsx')).length, 2);
  const csv = await exportRun(store, run, 'csv');
  assert.match(await fs.readFile(savedFile(csv.path, csv.files, '01-Сборочные задания FBS.csv'), 'utf8'), /9223372036854775806/);
  assert.doesNotMatch(await logTail(runLog(store, runId)), /fixture-(token|key|clientId)/);
});

test('выгрузки сохраняют свои папки, датируют файлы и уживаются в общем каталоге', async t => {
  const now = new Date(2026, 11, 4, 14, 5, 55).valueOf();
  t.mock.timers.enable({ apis: ['Date'], now });
  const fx = await fixture(t, request => ({
    body: request.url.searchParams.get('next') === '0' ? '{"next":1,"orders":[{"id":123}]}' : '{"next":0,"orders":[]}',
  }));
  const { service, store, user, requests } = fx;
  const shared = path.join(store.root, 'exports', 'Общий архив');
  const other = path.join(store.root, 'Заказы');
  await Promise.all([fs.mkdir(shared), fs.mkdir(other)]);
  const name = 'Статусы сборочных заданий FBS';
  const spec = { name, folder: 'WB / Заказы', format: 'xlsx', entries: [{ templateId: 'wb-orders' }] };
  const first = service.saveJob(user, { ...spec, exportDirectory: shared });
  const second = service.saveJob(user, { ...spec, format: 'csv', exportDirectory: shared,
    schedule: { days: [new Date(now).getDay()], time: '14:05' } });

  const runId = service.createRun(user, { kind: 'job', jobId: first });
  service.saveJob(user, { ...spec, id: first, exportDirectory: other });
  assert.equal(store.job(first).value.exportDirectory, other);
  assert.equal(store.job(second).value.exportDirectory, shared);
  const scheduled = [];
  store.scheduleJob(second, now - 60_000, null, null);
  await service.startScheduled(now, id => scheduled.push(id));
  assert.equal(scheduled.length, 1);
  assert.equal(store.run(scheduled[0]).job_id, second);

  await fx.run(runId);
  const base = `${name} 04.12.2026 14-05-55`;
  const run = store.run(runId);
  assert.equal(run.progress.exportPath, shared);
  assert.deepEqual(run.progress.exportFiles, [`${base}.xlsx`, `${base} — результат.json`]);
  const meta = JSON.parse(await fs.readFile(savedFile(shared, run.progress.exportFiles, ' — результат.json'), 'utf8'));
  assert.equal(meta.savedAt, new Date(now).toISOString());
  assert.equal(meta.id, runId);

  await fx.run(scheduled[0]);
  const automatic = store.run(scheduled[0]);
  assert.equal(automatic.progress.exportPath, shared);
  assert.deepEqual(automatic.progress.exportFiles, [`${base} (2) — 01-Сборочные задания FBS.csv`, `${base} (2) — результат.json`]);
  assert.deepEqual((await fs.readdir(shared)).sort(), [...run.progress.exportFiles, ...automatic.progress.exportFiles].sort());
  await assertWindowsExportAttributes(shared, [...run.progress.exportFiles, ...automatic.progress.exportFiles]);

  const moved = service.createRun(user, { kind: 'job', jobId: first });
  await fx.run(moved);
  assert.equal(store.run(moved).progress.exportPath, other);
  const requestCount = requests.length;
  const [copy1, copy2] = await Promise.all([exportRun(store, run, 'xlsx'), exportRun(store, run, 'xlsx')]);
  assert.equal(requests.length, requestCount);
  assert.equal(copy1.path, shared);
  assert.equal(copy2.path, shared);
  assert.deepEqual([copy1.files[0], copy2.files[0]].sort(), [`${base} (3).xlsx`, `${base} (4).xlsx`]);
  const saved = [...run.progress.exportFiles, ...automatic.progress.exportFiles, ...copy1.files, ...copy2.files].sort();
  assert.deepEqual((await fs.readdir(shared)).sort(), saved);
  await prune(store, now + 91 * 86_400_000);
  assert.equal(store.run(runId), null);
  assert.deepEqual((await fs.readdir(shared)).sort(), saved);
});

test('ошибка папки сохранения оставляет строки доступными для повторного экспорта', async t => {
  const fx = await fixture(t, () => ({ body: '{"next":0,"orders":[]}' }));
  const { service, store, user } = fx;
  const spec = { name: 'Поставки', format: 'csv', entries: [{ templateId: 'wb-orders' }] };
  assert.throws(() => service.saveJob(user, { ...spec, exportDirectory: 'отчёты' }), /полный путь/);
  const destination = path.join(store.root, 'Отчёты');
  const jobId = service.saveJob(user, { ...spec, exportDirectory: destination });
  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.ok(run.progress.exportError.includes(destination));
  assert.equal(run.progress.exportPath, undefined);
  assert.deepEqual(await fs.readdir(path.join(store.root, 'exports')), []);
  await fs.mkdir(destination);
  const saved = await exportRun(store, run, 'csv');
  assert.equal(saved.path, destination);
  assert.equal(saved.files.length, 2);

  service.saveJob(user, { ...spec, id: jobId, exportDirectory: '' });
  const defaultRun = service.createRun(user, { kind: 'job', jobId });
  await fx.run(defaultRun);
  const { exportPath, exportFiles } = store.run(defaultRun).progress;
  assert.equal(path.dirname(exportPath), path.join(store.root, 'exports'));
  await assertWindowsExportAttributes(exportPath, exportFiles);
});

test('сетевой журнал сохраняет адрес, метод и причину сбоя без значений параметров и ключей', async t => {
  const fx = await fixture(t);
  const runId = fx.service.createRun(fx.user, { kind: 'test', entry: {
    templateId: 'yandex-shipments', values: '{"campaignId":1234567890,"orderIds":[9876543210]}',
  } });
  await fx.run(runId, { fetcher: async (_url, options) => {
    assert.equal(options.headers.get('api-key'), 'fixture-key');
    const error = new Error('net::ERR_NAME_NOT_RESOLVED');
    throw new TypeError('Internal URL contains fixture-key', { cause: error });
  } });
  const log = await logTail(runLog(fx.store, runId));
  assert.doesNotMatch(log, /fixture-key|1234567890|9876543210|Internal URL/);
  const events = log.trim().split('\n').map(line => JSON.parse(line));
  const requests = events.filter(item => item.type === 'request');
  const failures = events.filter(item => item.type === 'network_error');
  assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].url, 'https://api.partner.market.yandex.ru/v2/campaigns/%7BcampaignId%7D/first-mile/shipments');
  assert.deepEqual(requests[0].queryFields, ['limit']);
  assert.deepEqual(requests[0].bodyFields, ['orderIds']);
  assert.deepEqual(requests.map(item => item.attempt), [1, 2, 3]);
  assert.deepEqual(failures.map(item => item.code), Array(3).fill('ERR_NAME_NOT_RESOLVED'));
  assert.ok(failures.every(item => Number.isSafeInteger(item.elapsedMs)));
  assert.match(fx.store.run(runId).progress.sources[0].error, /DNS.*ERR_NAME_NOT_RESOLVED/);
});

test('неверная структура и повтор курсора дают неполный результат без потери строк', async t => {
  const fx = await fixture(t, request => {
    if (request.url.pathname === '/api/v3/orders') return { body: '{"next":0,"orders":[{"id":1}]}' };
    if (request.url.pathname === '/v2/warehouse/list') return { body: '{"warehouses":[],"has_next":"false"}' };
    return { body: '{"status":"ERROR","result":{"shipments":[]}}' };
  });
  const job = fx.service.saveJob(fx.user, { name: 'Ошибки', format: 'csv', entries: [
    { templateId: 'wb-orders' }, { templateId: 'ozon-warehouses' }, { templateId: 'yandex-shipments', values: '{"campaignId":11}' },
  ] });
  const runId = fx.service.createRun(fx.user, { kind: 'job', jobId: job });
  await fx.run(runId);
  const run = fx.store.run(runId);
  assert.equal(run.state, 'partial');
  assert.equal(run.progress.sources[0].state, 'partial');
  assert.match(run.progress.sources[0].error, /не продвинулся/);
  assert.match(run.progress.sources[1].error, /boolean/);
  assert.match(run.progress.sources[2].error, /ошибке в теле/);
  assert.equal(fx.requests.length, 3);
  assert.equal(fx.store.pages(runId, 0)[0].rows, 1);
  assert.match(run.progress.exportPath, /ЧАСТИЧНО/);
});

test('тест черновика сохраняет образец при несовпадении схемы и не запрашивает следующую страницу', async t => {
  const fx = await fixture(t, () => ({ body: '{"other":[{"wide":9223372036854775807}],"next":1}' }));
  const runId = fx.service.createRun(fx.user, { kind: 'test', entry: { templateId: 'wb-orders' } });
  await fx.run(runId);
  assert.equal(fx.store.run(runId).state, 'failed');
  assert.equal(fx.requests.length, 1);
  assert.equal(fx.store.template('wb-orders').sample_run_id, runId);
  const received = await sample(fx.store, runId, 0);
  assert.equal(received.shape.other[0].wide, 'int64');
  assert.match(received.text, /9223372036854775807/);
});

test('после прерывания безопасный запуск продолжает зафиксированную страницу и версию', async t => {
  let during;
  const fx = await fixture(t, () => {
    during = fx.store.run(id).progress.sources[0].requests;
    return { body: '{"orders":[],"next":0}' };
  });
  const job = fx.service.saveJob(fx.user, { name: 'Возобновление', format: 'csv', entries: [{ templateId: 'wb-orders' }] });
  const id = fx.service.createRun(fx.user, { kind: 'job', jobId: job });
  await writePage(fx.store, id, 0, 0, 0, [{ id: 1 }]);
  fx.store.commitPage(id, 0, 0, 0, parseJson('{"value":9223372036854775807}'), 1, 'more', null);
  fx.store.updateRun(id, 'running', { sources: { 0: { name: 'Сборочные задания FBS', state: 'running', rows: 1 } } });
  const draft = fx.store.template('wb-orders').draft;
  fx.service.saveDraft(fx.user, stringify({ ...draft, name: 'Другая версия', path: '/new-path' }));
  fx.service.publish(fx.user, draft.id);
  const pending = [];
  await fx.service.recover(runId => pending.push(runId));
  assert.deepEqual(pending, [id]);
  assert.equal(fx.store.run(id).finished_at, null);
  await fx.run(id);
  assert.equal(fx.requests.length, 1);
  assert.equal(fx.requests[0].url.searchParams.get('next'), '9223372036854775807');
  assert.equal(fx.requests[0].url.pathname, '/api/v3/orders');
  assert.equal(fx.store.run(id).state, 'completed');
  assert.equal(fx.store.pages(id, 0).length, 2);
  assert.deepEqual(during, { done: 1, failed: 0, remaining: 1, exact: false });
  assert.deepEqual(fx.store.run(id).progress.sources[0].requests, { done: 2, failed: 0, remaining: 0, exact: true });
});

test('прогресс показывает остаток в ожидании лимита и учитывает повтор как тот же запрос', async t => {
  let runId;
  const steps = [];
  let triedSecond = false;
  const fx = await fixture(t, request => {
    const id = Number(request.url.searchParams.get('id'));
    const current = fx.store.run(runId);
    steps.push({ id, ...current.progress.sources[0].requests });
    if (id === 2 && !triedSecond) {
      triedSecond = true;
      return { status: 429, body: '{}', headers: { 'Retry-After': '2' } };
    }
    if (id === 2) return { status: 400, body: '{}' };
    return { body: JSON.stringify([{ id }]) };
  });
  const { service, store, user } = fx;
  const templateId = service.saveDraft(user, stringify({ connectionId: 'wildberries', endpointId: 'marketplace',
    name: 'Запросы по списку', method: 'GET', path: '/example', safeToRetry: true,
    parameters: [{ name: 'id', where: 'query', type: 'array', items: { type: 'integer' }, batchSize: 1, encoding: 'csv' }],
    limits: [{ id: 'example', type: 'bucket', refillMs: 200, burst: 1 }], response: { rows: '$' } }));
  service.publish(user, templateId);
  const processingId = service.saveProcessing(user, { templateId, name: 'Артикулы', columns: [{ path: 'id', name: 'ID' }] });
  const jobId = service.saveJob(user, { name: 'Выгрузка', format: 'csv', entries: [{ templateId, processingId, values: '{"id":[1,2,3]}' }] });
  runId = service.createRun(user, { kind: 'job', jobId });
  let waiting;
  await fx.run(runId, { wait: async () => { waiting = store.run(runId); } });
  assert.deepEqual(steps.map(({ id, done, failed, remaining }) => [id, done, failed, remaining]),
    [[1, 0, 0, 3], [2, 1, 0, 2], [2, 1, 0, 2], [3, 2, 1, 1]]);
  assert.ok(steps.every(step => step.exact));
  assert.equal(waiting.state, 'waiting');
  assert.deepEqual(waiting.progress.sources[0].requests, { done: 1, failed: 0, remaining: 2, exact: true });
  assert.equal(waiting.finished_at, null);
  const run = store.run(runId);
  assert.equal(run.state, 'partial');
  assert.deepEqual(run.progress.sources[0].requests, { done: 3, failed: 1, remaining: 0, exact: true });
  assert.ok(run.finished_at >= run.created);
  const summary = service.runSummary(user, runId);
  assert.equal(summary.finished_at, run.finished_at);
  assert.equal(service.workspace(user).runs.find(item => item.id === runId).finished_at, run.finished_at);
  const csv = await fs.readFile(savedFile(run.progress.exportPath, run.progress.exportFiles, '01-Артикулы.csv'), 'utf8');
  assert.equal(csv, '\ufeffID\r\n1\r\n3\r\n');
  store.updateRun(runId, run.state, { ...run.progress, exportPath: 'другой экспорт' }, run.finished_at + 1000);
  assert.equal(store.run(runId).finished_at, run.finished_at);
  assert.equal(store.run(runId).updated, run.finished_at + 1000);
});

test('время завершения старых запусков восстанавливается из журнала', async t => {
  const { store, user } = await fixture(t);
  const created = Date.now() - 10_000;
  const start = () => store.createRun({ owner: user.id, name: 'История', kind: 'test', snapshot: { sources: [] }, now: created });
  const recorded = start();
  const missing = start();
  const finished = created + 2000;
  store.updateRun(recorded, 'completed', {}, finished);
  store.updateRun(recorded, 'completed', {}, finished + 1500);
  store.updateRun(missing, 'cancelled', {}, finished);
  const filename = runLog(store, recorded);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, `${JSON.stringify({ at: new Date(finished).toISOString(), type: 'finished', state: 'completed' })}\n`);

  store.db.exec('ALTER TABLE runs DROP COLUMN finished_at');
  const reopened = new Store(store.root);
  try {
    assert.equal(reopened.run(recorded).finished_at, null);
    await new Service(reopened, null).restoreFinishedTimes();
    assert.equal(reopened.run(recorded).finished_at, finished);
    assert.equal(reopened.run(recorded).updated, finished + 1500);
    assert.equal(reopened.run(missing).finished_at, null);
  } finally {
    reopened.close();
  }
});

test('справочник обновляется явно, переносится описанием и защищён от циклов', async t => {
  const fx = await fixture(t, () => ({ body: '{"warehouses":[{"warehouse_id":9223372036854775807}],"has_next":false}' }));
  const { store, service, user } = fx;
  const original = store.template('ozon-warehouses').draft;
  const dependent = service.saveDraft(user, stringify({ ...original, id: 'dependent', parameters: original.parameters.map(parameter =>
    parameter.name === 'warehouse_ids' ? { ...parameter, reference: { templateId: original.id, mode: 'all', path: 'warehouse_id' } } : parameter) }));
  service.publish(user, dependent);
  assert.throws(() => service.createRun(user, { kind: 'test', entry: { templateId: dependent } }), /Сначала обновите/);
  const refresh = service.createRun(user, { kind: 'dictionary', entry: { templateId: original.id } });
  await fx.run(refresh);
  const result = service.createRun(user, { kind: 'test', entry: { templateId: dependent } });
  await fx.run(result);
  assert.match(fx.requests[1].body, /"warehouse_ids":\[9223372036854775807\]/);
  assert.equal(store.run(result).snapshot.sources[0].references.warehouse_ids, refresh);
  assert.throws(() => service.saveDraft(user, stringify({ ...original, parameters: store.template(dependent).draft.parameters.map(parameter =>
    parameter.reference ? { ...parameter, reference: { ...parameter.reference, templateId: dependent } } : parameter) })), /цикл/);
  const content = service.pack(user, { templateId: dependent });
  assert.doesNotMatch(content, /fixture-key|fixture-clientId/);
  const imported = service.import(user, content);
  assert.deepEqual(imported.connectionIds, ['ozon']);
  assert.equal(imported.templates, 2);
  assert.equal(imported.created.templates, 0);
});

test('пакеты не содержат ключей, конечный адрес защищён, параметры обычного пользователя ограничены', async t => {
  const fx = await fixture(t);
  const { service, store, user } = fx;
  const viewer = store.createUser('test-user', 'Viewer!23456', 'user');
  assert.equal(service.workspace(viewer).connections.length, 0);
  assert.equal(service.workspace(viewer).options.length, 3);
  assert.throws(() => service.pack(viewer, { connectionId: 'ozon' }), /настройщик/);
  assert.throws(() => service.credentialSettings(viewer, {}), /настройщик/);
  const initial = store.connection('wildberries');
  service.saveConnection(user, stringify({ ...initial, endpoints: initial.endpoints.map((endpoint, index) =>
    index ? endpoint : { ...endpoint, url: 'https://example.com' }) }));
  assert.equal(store.secretRef(initial.id, 'marketplace', 'default', 'production'), undefined);
  const template = store.template('wb-orders').published;
  const source = { connection: store.connection(initial.id), template, environment: 'production' };
  assert.throws(() => requestFor(source, { limit: 1000 }, { link: 'https://different.example/path' }), /за пределы/);
  assert.throws(() => service.saveDraft(user, stringify({ ...template, path: '//other.example' })), /относительным/);
});

test('пакет переносит выгрузку и цепочку обработок в существующий Маркет на другом ПК', async t => {
  const author = await fixture(t);
  const target = await fixture(t, ({ url }) => ({ body: url.pathname === '/v2/campaigns'
    ? '{"campaigns":[{"id":41}]}' : '{"orders":[{"id":7,"date":"2026-12-16"},{"id":9,"date":"2026-12-15"}]}' }));
  const { store, service, user } = author;
  const local = target.store.connection('yandex-market');
  store.putConnection(local);
  const login = { connectionId: local.id, endpointId: 'partner', profileId: 'default', environment: 'production' };
  service.credentialSettings(user, { ...login, values: { key: 'key-on-author-computer' } }, true);
  target.service.credentialSettings(target.user, { ...login, values: { key: 'key-on-target-computer' } }, true);
  const localKey = target.store.secretRef(local.id, 'partner', 'default', 'production').id;
  const localTemplate = target.store.template('yandex-shipments');

  function publish(name, method, path, rows, parameters = []) {
    const id = service.saveDraft(user, stringify({ name, folder: 'Заказы / Маркет', method, path, connectionId: local.id,
      endpointId: 'partner', parameters, response: { rows }, available: true }));
    service.publish(user, id);
    return id;
  }
  const shops = publish('Список компаний ЯМ', 'GET', '/v2/campaigns', 'campaigns');
  const orders = publish('Заказы ЯМ', 'POST', '/v1/businesses/{businessId}/orders', 'orders', [
    { name: 'businessId', type: 'integer', where: 'path', min: 1 },
    { name: 'fromDate', type: 'date', where: 'body', key: 'dates.creationDateFrom', required: true },
    { name: 'campaignIds', type: 'array', items: { type: 'integer' }, where: 'body',
      reference: { templateId: shops, mode: 'all', path: 'id' } },
  ]);
  await author.run(service.createRun(user, { kind: 'dictionary', entry: { templateId: shops } }));
  const filter = { name: 'Отмены ЯМ', folder: 'Маркет / Подготовка', templateId: orders,
    steps: [{ type: 'filter', path: 'date', valueType: 'date', operator: 'equals', value: { daysFromRun: 0 } }],
    columns: [{ name: 'Номер', path: 'id' }] };
  const filterId = service.saveProcessing(user, filter);
  const workbookId = service.saveProcessing(user, { name: 'Свод отмен', scope: 'workbook', folder: 'Маркет / Своды',
    sources: [{ alias: 'filtered', processingId: filterId, sheetId: 'result' }], steps: [],
    sheets: [{ id: 'report', name: 'Отмены', input: 'filtered', columns: filter.columns }] });
  const jobId = service.saveJob(user, { name: 'Отмены ЯМ', folder: 'Маркет / Ежедневные', format: 'xlsx', workbookProcessingId: workbookId,
    exportDirectory: path.join(store.root, 'exports'), schedule: { days: [1, 3], time: '10:00' },
    entries: [{ templateId: orders, processingId: filterId, values: '{"businessId":9223372036854775807,"fromDate":{"daysFromRun":0}}' }] });

  const single = parseJson(service.pack(user, { templateId: orders }));
  assert.deepEqual(single.templates.map(item => item.id).sort(), [orders, shops].sort());
  assert.deepEqual(single.processings, []);
  const recipe = parseJson(service.pack(user, { processingId: workbookId }));
  assert.deepEqual(recipe.processings.map(item => item.id).sort(), [workbookId, filterId].sort());
  assert.deepEqual(recipe.jobs, []);
  const content = service.pack(user, { jobId });
  assert.doesNotMatch(content, /key-on-author-computer|exportDirectory|schedule_cursor/);
  assert.match(content, /9223372036854775807/);
  const review = target.service.previewImport(target.user, content, { publish: true });
  assert.equal(review.connections[0].selection, 'yandex-market');
  assert.equal(review.jobs.length, 1);
  const before = target.requests.length;
  const warehouse = path.join(target.store.root, 'exports', 'Маркет');
  await fs.mkdir(warehouse);
  const imported = target.service.import(target.user, content, { jobs: { [jobId]: { directory: warehouse } } });
  assert.deepEqual(imported.created, { connections: 0, templates: 2, processings: 2, jobs: 1 });
  assert.ok(imported.jobResults[0].issues.some(issue => /Опубликуйте шаблон/.test(issue)));
  const activated = target.service.import(target.user, content, { publish: true });
  assert.deepEqual(activated.created, { connections: 0, templates: 0, processings: 0, jobs: 0 });
  assert.match(activated.jobResults[0].issues[0], /обновите справочник/);
  assert.equal(target.requests.length, before);
  assert.equal(target.store.connections().filter(item => item.name === 'Яндекс Маркет').length, 1);
  assert.deepEqual(target.store.template('yandex-shipments'), localTemplate);
  assert.equal(target.store.secretRef(local.id, 'partner', 'default', 'production').id, localKey);

  const importedJob = target.store.jobs().find(item => item.value.name === 'Отмены ЯМ');
  assert.equal(importedJob.value.schedule, null);
  assert.deepEqual(importedJob.value.importedSchedule, { days: [1, 3], time: '10:00' });
  assert.equal(importedJob.value.exportDirectory, warehouse);
  assert.match(importedJob.value.entries[0].values, /9223372036854775807/);
  const importedOrders = target.store.template(importedJob.value.entries[0].templateId);
  const importedShopId = importedOrders.published.parameters[2].reference.templateId;
  assert.notEqual(importedOrders.id, orders);
  assert.notEqual(importedShopId, shops);
  assert.equal(importedOrders.published.folder, 'Заказы/Маркет');
  const importedWorkbook = target.store.processing(importedJob.value.workbookProcessingId);
  assert.equal(importedWorkbook.sources[0].processingId, importedJob.value.entries[0].processingId);
  assert.equal(importedWorkbook.sources[0].sheetId, 'result');
  await target.run(target.service.createRun(target.user, { kind: 'dictionary', entry: { templateId: importedShopId } }));
  const today = new Date(2026, 11, 16, 12).valueOf();
  const runId = target.service.createRun(target.user, { kind: 'job', jobId: importedJob.id }, today);
  await target.run(runId);
  const run = target.store.run(runId);
  assert.equal(run.state, 'completed', run.progress.exportError);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(savedFile(run.progress.exportPath, run.progress.exportFiles, '.xlsx'));
  assert.deepEqual(book.getWorksheet('Отмены').getSheetValues().slice(1).map(row => row.slice(1)), [['Номер'], [7]]);
  assert.match(target.requests.at(-1).url.pathname, /9223372036854775807/);
  assert.equal(target.requests.at(-1).headers['api-key'], 'key-on-target-computer');
  assert.deepEqual(JSON.parse(target.requests.at(-1).body), { dates: { creationDateFrom: '2026-12-16' }, campaignIds: [41] });
  assert.deepEqual(target.service.import(target.user, content, { publish: true }).created,
    { connections: 0, templates: 0, processings: 0, jobs: 0 });

  const changed = store.template(orders).draft;
  service.saveDraft(user, stringify({ ...changed, name: 'Заказы ЯМ v2' }));
  service.publish(user, orders);
  const update = service.pack(user, { templateId: orders });
  const reviewUpdate = target.service.previewImport(target.user, update);
  const conflict = reviewUpdate.templates.find(item => item.id === orders);
  assert.equal(conflict.targetId, importedOrders.id);
  assert.equal(conflict.candidates.find(item => item.id === importedOrders.id).same, false);
  target.service.import(target.user, update, { records: { template: { [orders]: { action: 'update', targetId: importedOrders.id } } } });
  assert.equal(target.store.template(importedOrders.id).draft.name, 'Заказы ЯМ v2');
  assert.equal(target.store.template(importedOrders.id).published.name, 'Заказы ЯМ');

  const damaged = parseJson(content);
  damaged.jobs[0].workbookProcessingId = 'absent';
  const count = target.store.templates().length;
  assert.throws(() => target.service.import(target.user, stringify(damaged)), /обработку всей выгрузки/);
  assert.equal(target.store.templates().length, count);
  assert.equal(target.store.jobs().length, 1);
});

test('старый пакет переиспользует подключение, а перенос дубля сохраняет ссылки и версии', async t => {
  const { store, service, user } = await fixture(t);
  const original = store.connection('yandex-market');
  const importedConnection = { ...original, id: 'incoming-market', endpoints: [{ ...original.endpoints[0], id: 'market-endpoint' }],
    profiles: [{ ...original.profiles[0], id: 'market-key' }] };
  const oldPackage = JSON.stringify({ format: 'mp-api-config', version: 1, connections: [importedConnection], templates: [
    { id: 'other-orders', name: 'Дополнительные заказы', connectionId: importedConnection.id, endpointId: 'market-endpoint',
      profileId: 'market-key', method: 'GET', path: '/test/orders', folder: 'Папка / Вложенная', response: { rows: 'orders' } },
  ] });
  assert.deepEqual(service.import(user, oldPackage).connectionIds, [original.id]);
  const initial = store.templates().find(item => item.draft.path === '/test/orders');
  assert.equal(initial.draft.endpointId, 'partner');
  assert.equal(initial.version, 0);
  assert.equal(service.import(user, oldPackage).created.templates, 0);

  const separate = service.import(user, oldPackage, { connections: { 'incoming-market': '$new' }, publish: true });
  const source = store.connection(separate.connectionIds[0]);
  const duplicate = store.templates().find(item => item.draft.connectionId === source.id);
  assert.equal(duplicate.version, 1);
  const processingId = service.saveProcessing(user, { name: 'Обработка дубля', templateId: duplicate.id, steps: [], columns: [{ path: 'id', name: 'ID' }] });
  const jobId = service.saveJob(user, { name: 'Выгрузка дубля', format: 'csv', entries: [{ templateId: duplicate.id, processingId }] });
  const review = service.connectionTransfer(user, { connectionId: source.id });
  assert.ok(review.targets.some(item => item.id === original.id));
  assert.deepEqual(review.jobs, ['Выгрузка дубля']);
  assert.throws(() => service.deleteConnection(user, source.id), /Сначала перенесите/);
  assert.equal(service.connectionTransfer(user, { connectionId: source.id, targetId: original.id }), 1);
  assert.equal(store.template(duplicate.id).published.connectionId, original.id);
  assert.equal(store.template(duplicate.id).version, 2);
  assert.equal(store.versions(duplicate.id).at(-1).value.connectionId, source.id);
  assert.equal(store.job(jobId).value.entries[0].templateId, duplicate.id);
  assert.equal(store.processing(processingId).templateId, duplicate.id);
  service.deleteConnection(user, source.id);
  assert.equal(store.connection(source.id), null);
  assert.equal(service.import(user, oldPackage).created.templates, 0);
});

test('разбиение по байтам применяется только к разрешённому списку', () => {
  const connection = validateConnection({ id: 'example', name: 'Example', endpoints: [{ id: 'api', name: 'API', url: 'https://example.com' }] });
  const template = validateTemplate({ id: 'bytes', name: 'Bytes', connectionId: connection.id, endpointId: 'api',
    method: 'PUT', path: '/rows', maxBodyBytes: 48,
    parameters: [{ name: 'ids', type: 'array', where: 'body', items: { type: 'string' }, splitForBody: true }],
    response: { rows: '$' } }, connection);
  const values = inputValues(template, { ids: ['кириллица', 'ещё строка', 'и ещё'] });
  const output = [...batches({ template, connection, environment: 'production' }, values)];
  assert.ok(output.length > 1);
  assert.deepEqual(output.flatMap(item => item.ids), values.ids);
});

test('лимиты общие для шаблонов и учитывают параллельность, 4XX, ресурсную квоту и Retry-After', async () => {
  let now = 1_800_000_000_000;
  const waited = [];
  const limiter = new LimitScheduler({ now: () => now, wait: async ms => { now += ms; waited.push(ms); } });
  const connection = { policyId: 'provider', account: 'seller', limits: [] };
  const env = { connection, environment: 'production' };
  const wb = { ...env, template: { limits: [{ id: 'bucket', type: 'bucket', burst: 1, refillMs: 200, badRequestCost: 10 }] } };
  const first = await limiter.acquire(wb, {}, {});
  first(400);
  const second = await limiter.acquire({ ...wb, template: { ...wb.template, id: 'other' } }, {}, {});
  assert.deepEqual(waited, [2000]);
  second(429, new Headers({ 'retry-after': '3' }));
  const third = await limiter.acquire(wb, {}, {});
  assert.deepEqual(waited, [2000, 3000]);
  third(200);
  const ym = { ...env, template: { limits: [
    { id: 'parallel', type: 'concurrency', max: 1, scopeParam: ['campaignId'] },
    { id: 'quota', type: 'resource', scopeParam: ['campaignId'] },
  ] } };
  const campaign1 = await limiter.acquire(ym, { campaignId: 1 }, {});
  const campaign2 = await limiter.acquire(ym, { campaignId: 2 }, {});
  campaign2(200);
  campaign1(420, new Headers({
    'x-ratelimit-resource-remaining': '0', 'x-ratelimit-resource-until': new Date(now + 10_000).toISOString(),
  }));
  assert.equal((await limiter.acquire(ym, { campaignId: 2 }, {}))(200), null);
  assert.equal(waited.length, 2);
  (await limiter.acquire(ym, { campaignId: 1 }, {}))(200);
  assert.equal(waited.at(-1), 10_000);
});

test('расписание сохраняет обычный формат и проверяет границы повторов', () => {
  const once = { days: [1, 3], time: '08:15' };
  assert.equal(validateSchedule(null), null);
  assert.deepEqual(validateSchedule({ ...once, days: [3, 1, 1] }), once);
  assert.deepEqual(scheduleTimes(once).times, ['08:15']);
  const repeat = { ...once, intervalHours: 3, endTime: '17:15' };
  assert.deepEqual(validateSchedule(repeat), repeat);
  assert.deepEqual(scheduleTimes(repeat).times, ['08:15', '11:15', '14:15', '17:15']);
  assert.deepEqual(scheduleTimes({ ...repeat, endTime: '17:14' }).times, ['08:15', '11:15', '14:15']);
  const hourly = scheduleTimes({ time: '00:00', intervalHours: 1 }).times;
  assert.equal(hourly.length, 24);
  assert.equal(hourly.at(-1), '23:00');
  for (const intervalHours of [0, -1, 1.5, 24, NaN, '3', null, undefined]) {
    assert.throws(() => validateSchedule({ ...repeat, intervalHours }), /интервал/);
  }
  for (const endTime of ['24:00', '07:15', '08:15', '12:60', '', null]) {
    assert.throws(() => validateSchedule({ ...repeat, endTime }), /Окончание/);
  }
  assert.throws(() => validateSchedule({ ...repeat, endTime: '11:14' }), /один запуск/);
  assert.throws(() => validateSchedule({ ...repeat, days: [] }), /дни недели/);
});

test('повторы привязаны к часам выбранного дня и не переносятся за полночь', () => {
  const slot = (day, hour, minute = 0) => new Date(2026, 10, day, hour, minute).valueOf();
  const schedule = { days: [1, 3], time: '06:20', intervalHours: 5, endTime: '20:00' };
  assert.equal(latestSlot(schedule, slot(16, 6, 19)), slot(11, 16, 20));
  assert.equal(latestSlot(schedule, slot(16, 6, 20)), slot(16, 6, 20));
  assert.equal(latestSlot(schedule, slot(16, 11, 19)), slot(16, 6, 20));
  assert.equal(latestSlot(schedule, slot(16, 11, 20)), slot(16, 11, 20));
  assert.equal(latestSlot(schedule, slot(16, 23, 59)), slot(16, 16, 20));
  assert.equal(latestSlot(schedule, slot(17, 15)), slot(16, 16, 20));
  assert.equal(latestSlot(schedule, slot(18, 6, 20)), slot(18, 6, 20));
  const midnight = { days: [1, 2], time: '00:00', intervalHours: 1 };
  assert.equal(latestSlot(midnight, slot(16, 23, 59)), slot(16, 23));
  assert.equal(latestSlot(midnight, slot(17, 0)), slot(17, 0));
});

test('расписание догоняет только последнее событие и перепроверяет через 10 минут', () => {
  const now = new Date(2026, 10, 19, 12).valueOf();
  const start = new Date(2026, 10, 19, 9).valueOf();
  const job = { value: { schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } },
    schedule_cursor: now - 3 * 86_400_000, pending_at: null, pending_slot: null };
  const deferred = scheduleDecision(job, true, now);
  assert.deepEqual(deferred, { cursor: start, pendingAt: now + DEFER_MS, pendingSlot: start, start: false });
  const pending = { ...job, schedule_cursor: deferred.cursor, pending_at: deferred.pendingAt, pending_slot: deferred.pendingSlot };
  assert.equal(scheduleDecision(pending, false, now + 60_000), null);
  assert.equal(scheduleDecision(pending, true, now + DEFER_MS).pendingAt, now + 2 * DEFER_MS);
  const due = scheduleDecision(pending, false, now + DEFER_MS);
  assert.equal(due.start, true);
  assert.equal(due.scheduledFor, start);
});

function dailyTemplate(from, to) {
  return { name: 'Воронка по дням', connectionId: 'wildberries', endpointId: 'marketplace',
    method: 'POST', path: FUNNEL_PATH, available: true, parameters: [
      { name: from, key: 'selectedPeriod.start', type: 'date', where: 'body', required: true },
      { name: to, key: 'selectedPeriod.end', type: 'date', where: 'body', required: true },
      { name: 'sku', type: 'integer', where: 'body' },
    ], period: { from, to, daysPerRequest: 1 }, response: { rows: 'data.products' } };
}

test('публикация переносит даты всех источников, сохраняя расписание, обработки и снимок запуска', async t => {
  const fx = await fixture(t, () => ({ body: '{"data":{"products":[{"id":42}]}}' }));
  const { service, store, user } = fx;
  const viewer = store.createUser('viewer', 'Viewer!23456', 'user');
  const templateId = service.saveDraft(user, stringify(dailyTemplate('beginDate', 'endDate')));
  const first = service.previewPublish(user, templateId);
  assert.deepEqual(first.templates, []);
  service.publish(user, templateId, first.revision);
  const processingId = service.saveProcessing(user, { name: 'По дате', scope: 'workbook', steps: [],
    sources: [{ alias: 'daily', templateId, requestFields: [{ name: 'day', path: 'beginDate' }] }],
    sheets: [{ name: 'Дни', input: 'daily', columns: [{ name: 'Дата', path: 'request.day' }] }] });
  const fixed = '{"beginDate":"2026-05-01","endDate":"2026-05-02","sku":9223372036854775807}';
  const relative = '{"beginDate":{"daysFromRun":-2},"endDate":{"daysFromRun":-1}}';
  const jobId = service.saveJob(user, { name: 'Два периода', format: 'xlsx',
    entries: [{ templateId, values: fixed }, { templateId, values: relative }] });
  const scheduled = service.saveJob(viewer, { name: 'Ежедневно', format: 'xlsx', entries: [{ templateId, values: relative }],
    workbookProcessingId: processingId, schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } });
  const deleted = service.saveJob(user, { name: 'Удалена', format: 'csv', entries: [{ templateId, values: fixed }] });
  service.deleteJob(user, deleted);
  const now = new Date(2026, 4, 12, 9).valueOf();
  store.scheduleJob(scheduled, now - 1000, null, null);
  const runId = service.createRun(user, { kind: 'job', jobId }, now);
  const snapshot = store.run(runId).snapshot;
  service.saveDraft(user, stringify({ id: templateId, ...dailyTemplate('dateFrom', 'dateTo') }));
  assert.throws(() => service.previewPublish(viewer, templateId), /настройщик/);
  const review = service.previewPublish(user, templateId);
  assert.equal(review.templates[0].version, 1);
  assert.ok(review.templates[0].changes.includes('beginDate → dateFrom'));
  assert.deepEqual(review.jobs.map(job => [job.scheduled, job.moves.length, job.issues]), [[false, 2, []], [true, 1, []]]);
  assert.match(review.processings[0].notes[0], /beginDate → dateFrom/);
  assert.doesNotMatch(stringify(review), /2026-05-01|9223372036854775807|daysFromRun/);
  assert.equal(store.job(jobId).value.entries[0].values, fixed);
  assert.equal(store.processing(processingId).sources[0].requestFields[0].path, 'beginDate');
  assert.equal(store.template(templateId).version, 1);
  const failure = t.mock.method(store, 'putProcessing', () => { throw new Error('Ошибка записи обработки'); });
  assert.throws(() => service.publish(user, templateId, review.revision), /Ошибка записи обработки/);
  failure.mock.restore();
  assert.equal(store.template(templateId).version, 1);
  assert.equal(store.job(jobId).value.entries[0].values, fixed);
  assert.equal(store.job(scheduled).value.entries[0].values, relative);
  assert.equal(service.publish(user, templateId, review.revision), 2);
  assert.throws(() => service.publish(user, templateId, review.revision), /Повторите проверку/);
  const job = store.job(jobId).value;
  assert.equal(job.entries[0].values, '{"sku":9223372036854775807,"dateFrom":"2026-05-01","dateTo":"2026-05-02"}');
  assert.deepEqual(parseJson(job.entries[1].values), { dateFrom: { daysFromRun: -2 }, dateTo: { daysFromRun: -1 } });
  assert.deepEqual(job.previousParameters.entries.map(entry => entry.values), [fixed, relative]);
  assert.doesNotMatch(service.pack(user, { jobId }), /previousParameters|beginDate/);
  assert.equal(store.job(deleted).value.entries[0].values, fixed);
  assert.equal(store.job(scheduled).schedule_cursor, now - 1000);
  assert.equal(store.job(scheduled).owner, viewer.id);
  assert.equal(store.processing(processingId).sources[0].requestFields[0].path, 'dateFrom');
  assert.deepEqual(store.run(runId).snapshot, snapshot);
  const queued = [];
  await service.startScheduled(now, id => queued.push(id));
  assert.equal(queued.length, 1);
  await fx.run(queued[0]);
  const run = store.run(queued[0]);
  assert.equal(run.state, 'completed', run.progress.exportError);
  assert.equal(run.progress.exportError, undefined);
  assert.deepEqual(fx.requests.map(req => JSON.parse(req.body).selectedPeriod), [
    { start: '2026-05-10', end: '2026-05-10' }, { start: '2026-05-11', end: '2026-05-11' },
  ]);
});

test('неоднозначные поля остаются до ручного решения, несовместимая выгрузка не отправляет запросов', async t => {
  const { service, store, user } = await fixture(t);
  const initial = dailyTemplate('from', 'to');
  initial.parameters.push({ name: 'oldFilter', type: 'string', where: 'query' });
  const templateId = service.saveDraft(user, stringify(initial));
  service.publish(user, templateId);
  const values = '{"from":"2026-05-01","to":"2026-05-02","oldFilter":"active"}';
  const jobId = service.saveJob(user, { name: 'С фильтром', format: 'csv', entries: [{ templateId, values }],
    schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } });
  const next = dailyTemplate('dateFrom', 'to');
  next.parameters.push({ ...next.parameters[0], name: 'alternative', required: false },
    { name: 'region', type: 'string', where: 'query', required: true });
  service.saveDraft(user, stringify({ ...next, id: templateId }));
  const stale = service.previewPublish(user, templateId);
  const job = store.job(jobId).value;
  service.saveJob(user, { ...job, name: 'Новые настройки' });
  assert.throws(() => service.publish(user, templateId, stale.revision), /Повторите проверку/);
  assert.equal(store.template(templateId).version, 1);
  const review = service.previewPublish(user, templateId);
  assert.deepEqual(review.jobs[0].moves, []);
  assert.match(review.jobs[0].issues[0], /Воронка по дням.*from.*oldFilter.*dateFrom/);
  assert.ok(review.templates[0].changes.some(text => text.includes('обязательный параметр «region»')));
  service.publish(user, templateId, review.revision);
  assert.equal(store.job(jobId).value.entries[0].values, values);
  assert.equal(service.workspace(user).jobs[0].needsParameters, true);
  assert.throws(() => service.createRun(user, { kind: 'job', jobId }), /oldFilter/);
  const now = new Date(2026, 4, 12, 9).valueOf();
  store.scheduleJob(jobId, now - 1000, null, null);
  const queued = [];
  await service.startScheduled(now, id => queued.push(id));
  assert.deepEqual(queued, []);
  assert.match(store.runs()[0].progress.error, /oldFilter/);
  const suggestion = service.syncParameters(user, { templateId, version: 2, values });
  assert.deepEqual(suggestion.unknown, ['from', 'oldFilter']);
  assert.deepEqual(suggestion.moves, []);
  const corrected = { dateFrom: '2026-05-01', to: '2026-05-02' };
  assert.match(service.syncParameters(user, { templateId, version: 2, values: stringify(corrected) }).issue, /region/);
  const entry = { templateId, values: stringify({ ...corrected, region: 'Moscow' }) };
  assert.throws(() => service.saveJob(user, { ...job, entries: [{ ...entry, templateVersion: 1 }] }), /Версия шаблона/);
  service.saveJob(user, { ...job, entries: [{ ...entry, templateVersion: 2 }] });
  assert.deepEqual(service.workspace(user).jobs[0].setup, []);
  assert.equal(store.job(jobId).value.previousParameters.entries[0].values, values);
});

test('синхронизация по истории версий и обновление пакетом не перезаписывают занятые поля', async t => {
  const { service, store, user } = await fixture(t);
  const templateId = service.saveDraft(user, stringify(dailyTemplate('from', 'to')));
  service.publish(user, templateId);
  const values = '{"from":{"daysFromRun":-7},"to":{"daysFromRun":-1},"sku":9223372036854775807}';
  const jobId = service.saveJob(user, { name: 'Старая выгрузка', format: 'csv', entries: [{ templateId, values }] });
  // Simulate older installations, where publishing did not migrate the saved job.
  service.saveDraft(user, stringify({ id: templateId, ...dailyTemplate('start', 'end') }));
  store.publish(templateId);
  service.saveDraft(user, stringify({ id: templateId, ...dailyTemplate('begin', 'finish') }));
  store.publish(templateId);
  const job = store.job(jobId).value;
  const raw = job.entries[0].values;
  const sync = service.syncParameters(user, { templateId, version: 3, values: raw });
  assert.deepEqual(sync.moves, ['from → begin', 'to → finish']);
  assert.deepEqual(sync.unknown, []);
  assert.match(sync.json, /9223372036854775807/);
  assert.equal(store.job(jobId).value.entries[0].values, raw);
  const conflict = service.syncParameters(user, { templateId, version: 3,
    values: stringify({ ...parseJson(raw), begin: '2026-01-01' }) });
  assert.deepEqual(conflict.unknown, ['from']);
  assert.equal(parseJson(conflict.json).begin, '2026-01-01');
  assert.deepEqual(parseJson(conflict.json).from, { daysFromRun: -7 });
  service.saveJob(user, { ...job, entries: [{ templateId, values: sync.json }] });
  const pack = parseJson(service.pack(user, { templateId }));
  Object.assign(pack.templates[0], dailyTemplate('dateFrom', 'dateTo'));
  const options = { publish: true, records: { template: { [templateId]: { action: 'update', targetId: templateId } } } };
  const content = stringify(pack);
  const preview = service.previewImport(user, content, options);
  assert.match(preview.publication.jobs[0].moves[0], /begin → dateFrom/);
  assert.throws(() => service.import(user, content, { ...options, publicationRevision: null }), /Повторите проверку/);
  assert.equal(store.template(templateId).version, 3);
  service.import(user, content, { ...options, publicationRevision: preview.publication.revision });
  assert.equal(store.template(templateId).version, 4);
  assert.match(store.job(jobId).value.entries[0].values, /"dateFrom":\{"daysFromRun":-7\}/);
  assert.equal(service.workspace(user).jobs[0].needsParameters, false);
});

test('проверка зависимых запросов находит обязательное поле и учитывает значение по умолчанию', async t => {
  const { service, store, user } = await fixture(t);
  const common = { method: 'GET', connectionId: 'wildberries', endpointId: 'marketplace', response: { rows: 'rows' } };
  const listId = service.saveDraft(user, stringify({ ...common, name: 'Кампании', path: '/list' }));
  service.publish(user, listId);
  const templateId = service.saveDraft(user, stringify({ ...common, name: 'Статистика', path: '/stats', parameters: [
    { name: 'ids', where: 'query', type: 'array', items: { type: 'integer' }, encoding: 'csv',
      reference: { mode: 'all', refresh: 'run', templateId: listId, path: 'id' } },
  ] }));
  service.publish(user, templateId);
  const jobId = service.saveJob(user, { name: 'Реклама', format: 'csv', entries: [{ templateId }] });
  const original = store.job(jobId).value;
  const region = { name: 'region', required: true, type: 'string', where: 'query' };
  service.saveDraft(user, stringify({ ...store.template(listId).draft, parameters: [region] }));
  const review = service.previewPublish(user, listId);
  assert.match(review.jobs[0].issues[0], /Зависимый запрос «Кампании».*region/);
  assert.throws(() => service.publish(user, listId), /Повторите проверку/);
  service.saveDraft(user, stringify({ ...store.template(listId).draft, parameters: [{ ...region, default: 'all' }] }));
  assert.throws(() => service.publish(user, listId, review.revision), /Повторите проверку/);
  const fixed = service.previewPublish(user, listId);
  assert.deepEqual(fixed.jobs[0].issues, []);
  service.publish(user, listId, fixed.revision);
  assert.deepEqual(store.job(jobId).value, original);
  const run = store.run(service.createRun(user, { kind: 'job', jobId }));
  assert.equal(run.snapshot.sources[1].values.region, 'all');
});

test('выгрузка по часам сохраняет отдельные файлы и объединяет пропущенные запуски', async t => {
  const at = (hour, minute = 15) => new Date(2026, 10, 16, hour, minute).valueOf();
  t.mock.timers.enable({ apis: ['Date'], now: at(7) });
  const fx = await fixture(t, () => ({ body: '{"orders":[],"next":0}' }));
  const { service, store, user } = fx;
  const exportDirectory = path.join(store.root, 'Цены');
  await fs.mkdir(exportDirectory);
  const schedule = { days: [1, 3], time: '08:15', intervalHours: 3, endTime: '20:15' };
  const spec = { name: 'Цены', format: 'xlsx', entries: [{ templateId: 'wb-orders' }], exportDirectory, schedule };
  const id = service.saveJob(user, spec);
  const runs = [];
  async function tick(now) {
    t.mock.timers.setTime(now);
    await service.startScheduled(now, runId => runs.push(runId));
  }
  await tick(at(8, 14));
  assert.equal(runs.length, 0);
  await tick(at(8));
  await fx.run(runs[0]);
  await tick(at(8, 16));
  assert.equal(runs.length, 1);
  await tick(at(11));
  assert.equal(runs.length, 2);
  await tick(at(14));
  assert.equal(store.job(id).pending_at, at(14, 25));
  service.saveJob(user, { ...spec, id, folder: 'История' });
  assert.equal(store.job(id).pending_slot, at(14));
  await fx.run(runs[1]);
  await tick(at(14, 24));
  assert.equal(runs.length, 2);
  await tick(at(14, 25));
  await fx.run(runs[2]);
  await tick(at(21));
  await fx.run(runs[3]);
  await tick(at(22));
  assert.deepEqual(runs.map(runId => store.run(runId).snapshot.scheduledFor), [at(8), at(11), at(14), at(20)]);
  const files = await fs.readdir(exportDirectory);
  assert.equal(files.length, 8);
  for (const runId of runs) {
    const { progress } = store.run(runId);
    assert.ok(files.includes(path.basename(savedFile(exportDirectory, progress.exportFiles, '.xlsx'))));
    const meta = JSON.parse(await fs.readFile(savedFile(exportDirectory, progress.exportFiles, '.json'), 'utf8'));
    assert.equal(meta.id, runId);
  }
  service.saveJob(user, { ...spec, id, schedule: { ...schedule, intervalHours: 1, endTime: '23:15' } });
  await tick(at(22, 16));
  assert.equal(runs.length, 4);
  await tick(at(23));
  assert.equal(runs.length, 5);
});

test('пакет переносит интервал повторов, сохраняя расписание выключенным до подтверждения', async t => {
  const source = await fixture(t);
  const target = await fixture(t);
  const schedule = { days: [0, 1, 3], time: '00:30', intervalHours: 4, endTime: '21:00' };
  const jobId = source.service.saveJob(source.user, { name: 'Цены', format: 'csv', schedule,
    entries: [{ templateId: 'wb-orders' }] });
  const content = source.service.pack(source.user, { jobId });
  assert.deepEqual(target.service.previewImport(target.user, content, {}).jobs[0].schedule, schedule);
  target.service.import(target.user, content, { publish: true });
  const [job] = target.store.jobs();
  assert.equal(job.value.schedule, null);
  assert.deepEqual(job.value.importedSchedule, schedule);
  assert.deepEqual(parseJson(target.service.pack(target.user, { jobId: job.id })).jobs[0].schedule, schedule);
  target.service.saveJob(target.user, { ...job.value, schedule: job.value.importedSchedule });
  assert.deepEqual(target.store.job(job.id).value.schedule, schedule);
  assert.equal(target.store.job(job.id).value.importedSchedule, undefined);
});

test('расписание сдвигает относительный период каждый день и сохраняет фиксированные даты', async t => {
  const fx = await fixture(t, () => ({ body: '{"orders":[],"next":0}' }));
  const firstDay = new Date(2026, 4, 12, 9);
  const nextDay = new Date(2026, 4, 13, 9);
  const values = '{"dateFrom":{"daysFromRun":-1},"dateTo":{"daysFromRun":0}}';
  const jobId = fx.service.saveJob(fx.user, { name: 'Скользящий период', format: 'csv',
    schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' },
    entries: [
      { templateId: 'wb-orders', values },
      { templateId: 'wb-orders', values: '{"dateFrom":"2026-05-01","dateTo":"2026-05-02"}' },
    ],
  });
  fx.store.scheduleJob(jobId, firstDay.valueOf() - 1000, null, null);
  const started = [];
  const enqueue = runId => started.push(runId);
  await fx.service.startScheduled(firstDay.valueOf(), enqueue);
  await fx.run(started[0]);
  await fx.service.startScheduled(nextDay.valueOf(), enqueue);
  await fx.run(started[1]);
  assert.equal(started.length, 2);
  const periods = started.map(id => fx.store.run(id).snapshot.sources.map(({ values }) => [values.dateFrom, values.dateTo]));
  assert.deepEqual(periods, [
    [['2026-05-11', '2026-05-12'], ['2026-05-01', '2026-05-02']],
    [['2026-05-12', '2026-05-13'], ['2026-05-01', '2026-05-02']],
  ]);
  assert.equal(fx.store.job(jobId).value.entries[0].values, values);
  assert.equal(fx.requests[0].url.searchParams.get('dateFrom'), String(Date.parse('2026-05-11T00:00:00Z') / 1000));
  assert.equal(fx.requests[2].url.searchParams.get('dateTo'), String(Date.parse('2026-05-13T23:59:59Z') / 1000));
});

test('относительные даты разрешаются во вложенных полях и сохраняют местное время', () => {
  const connection = validateConnection({ id: 'example', name: 'Example', endpoints: [{ id: 'api', name: 'API', url: 'https://example.com' }] });
  const template = validateTemplate({ id: 'period', name: 'Period', connectionId: connection.id, endpointId: 'api',
    method: 'POST', path: '/rows', parameters: [
      { name: 'period', type: 'object', where: 'body', properties: {
        start: { type: 'datetime' }, days: { type: 'array', items: { type: 'date' } },
      } },
    ], response: { rows: '$' },
  }, connection);
  const day = new Date(2026, 2, 8, 23, 15);
  const values = { period: { start: { daysFromRun: -1, time: '09:30' }, days: [{ daysFromRun: -8 }, '2026-03-08'] } };
  assert.deepEqual(inputValues(template, values, false, day), {
    period: { start: new Date(2026, 2, 7, 9, 30).toISOString(), days: ['2026-02-28', '2026-03-08'] },
  });
  assert.throws(() => inputValues(template, { period: { days: [{ daysFromRun: 0.5 }] } }, false, day), /целое смещение/);
});

test('обработка воронки разворачивает периоды в новые строки из сохранённых и свежих данных', async t => {
  const responses = JSON.stringify({ data: { products: [
    { product: { nmId: '9007199254740993', title: 'Карточка', vendorCode: '0001', brandName: 'Марка', stocks: { balanceSum: 12 } },
      statistic: {
        selected: { period: { start: '2026-11-18', end: '2026-11-19' }, orderCount: 0, timeToReady: { days: 1 },
          wbClub: { orderCount: 0 }, conversions: { buyoutPercent: 76 } },
        past: { period: { start: '2026-11-16', end: '2026-11-17' }, orderCount: 5 },
        comparison: { orderCountDynamic: 100 },
      } },
    { product: { nmId: 222, title: 'Вторая карточка' }, statistic: {
      selected: { period: { start: '2026-11-18', end: '2026-11-19' } }, past: {},
    } },
  ] } });
  const fx = await fixture(t, () => ({ body: responses }));
  const { service, user, store } = fx;
  const draft = service.saveDraft(user, stringify({
    id: 'funnel', name: 'Исходная статистика', connectionId: 'wildberries', endpointId: 'marketplace',
    method: 'POST', path: FUNNEL_PATH, available: true, response: { rows: 'data.products',
      columns: [{ name: 'Статистика (JSON)', path: 'statistic' }] },
  }));
  service.publish(user, draft);
  const processingId = service.saveProcessing(user, { templateId: draft, name: 'Разворот воронки' });
  const originalJob = service.saveJob(user, {
    name: 'Исходник', format: 'csv', entries: [{ templateId: draft }],
  });
  const originalId = service.createRun(user, { kind: 'job', jobId: originalJob });
  await fx.run(originalId);
  const raw = store.run(originalId);
  const variant = service.processingFromRun(user, raw, { processingId, source: 0 });
  const output = await exportRun(store, raw, 'xlsx', variant);
  assert.equal(fx.requests.length, 1);
  assert.ok(await fs.stat(raw.progress.exportPath));
  const meta = JSON.parse(await fs.readFile(savedFile(output.path, output.files, ' — результат.json'), 'utf8'));
  assert.deepEqual(meta.tables, [{ name: 'Разворот воронки', rows: 3 }]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(savedFile(output.path, output.files, '.xlsx'));
  const sheet = workbook.worksheets[0];
  assert.deepEqual(sheet.getRow(1).values.slice(1), FUNNEL_COLUMNS.map(column => column.name));
  assert.equal(sheet.rowCount, 4);
  const cell = (row, field) => sheet.getRow(row).getCell(FUNNEL_COLUMNS.findIndex(column => column.path === field) + 1).value;
  assert.deepEqual(sheet.getRow(2).values.slice(1, 9),
    ['9007199254740993', 'Карточка', '0001', 'Марка', 12, 'Текущий', '2026-11-18', '2026-11-19']);
  assert.deepEqual(sheet.getRow(3).values.slice(1, 9),
    ['9007199254740993', 'Карточка', '0001', 'Марка', 12, 'Предыдущий', '2026-11-16', '2026-11-17']);
  assert.equal(cell(2, 'statistic.orderCount'), 0);
  assert.equal(cell(3, 'statistic.orderCount'), 5);
  assert.equal(cell(2, 'statistic.timeToReady.days'), 1);
  assert.equal(cell(2, 'statistic.conversions.buyoutPercent'), 76);
  assert.equal(cell(3, 'statistic.conversions.buyoutPercent'), null);
  assert.equal(cell(4, 'product.nmId'), 222);

  const processedJob = service.saveJob(user, { name: 'Обработанные данные', format: 'csv',
    entries: [{ templateId: draft, processingId }, { templateId: draft }] });
  const processedId = service.createRun(user, { kind: 'job', jobId: processedJob });
  service.saveProcessing(user, { id: processingId, templateId: draft, name: 'Другое имя', columns: FUNNEL_COLUMNS.slice(0, 5) });
  await fx.run(processedId);
  const processed = store.run(processedId);
  assert.equal(processed.state, 'completed');
  const info = JSON.parse(await fs.readFile(savedFile(processed.progress.exportPath, processed.progress.exportFiles, ' — результат.json'), 'utf8'));
  assert.deepEqual(info.tables, [
    { name: 'Разворот воронки', rows: 3 }, { name: 'Исходная статистика', rows: 2 },
  ]);
  const preview = await service.result(user, { runId: processedId, source: 0, offset: 0 });
  assert.equal(preview.rows.length, 3);
  assert.equal(preview.rows[1].periodType, 'Предыдущий');
});

function installAdvertising(fx) {
  const { service, user, store } = fx;
  const bundle = require('../examples/wb-search-clusters.json');
  const imported = service.import(user, JSON.stringify(bundle));
  assert.equal(imported.created.templates, 3);
  const connection = store.connection(imported.connectionIds[0]);
  const url = store.connection('wildberries').endpoints[0].url;
  service.saveConnection(user, stringify({ ...connection, endpoints: [{ ...connection.endpoints[0], url }] }));
  service.credentialSettings(user, {
    connectionId: connection.id, endpointId: 'advert', profileId: 'default', environment: 'production',
    values: { token: 'fixture-advert-token' },
  }, true);
  const templates = bundle.templates.map(item => store.templates().find(record =>
    record.draft.connectionId === connection.id && record.draft.path === item.path));
  assert.throws(() => service.publish(user, templates[2].id), /справочника из того же подключения/);
  for (const template of templates) service.publish(user, template.id);
  return templates.map(template => template.id);
}

test('цепочка WB обновляет состав кампаний и отправляет точные пары порциями по 100', async t => {
  const countPath = '/adv/v1/promotion/count';
  const detailPath = '/api/advert/v3/adverts';
  const statsPath = '/adv/v1/normquery/stats';
  const ids = Array.from({ length: 50 }, (_, i) => String(100 + i)).concat('9223372036854775807');
  let campaigns = ids;
  let productIds = ['10', '9223372036854775806'];
  const fx = await fixture(t, request => {
    if (request.url.pathname === countPath) {
      const list = entries => entries.map(advertId => `{"advertId":${advertId}}`).join(',');
      return { body: `{"adverts":[{"advert_list":[${list(campaigns.slice(0, 32))}]},{"advert_list":[${list(campaigns.slice(-22))}]}]}` };
    }
    if (request.url.pathname === detailPath) {
      const requested = request.url.searchParams.get('advertIds').split(',');
      const nms = [...productIds, productIds[0]].map(nmId => `{"nmId":${nmId}}`).join(',');
      return { body: `{"adverts":[${requested.map(advertId => `{"advertId":${advertId},"nms":[${nms}]}`).join(',')}]}` };
    }
    return { body: `{"items":${stringify(parseJson(request.body).items)}}` };
  });
  const { service, store, user, requests } = fx;
  const [countId, detailId, statsId] = installAdvertising(fx);
  const values = '{"from":{"daysFromRun":-2},"to":{"daysFromRun":-1}}';
  const day = new Date(2026, 10, 20, 9).valueOf();
  const entry = { templateId: statsId, values };

  const previewId = service.createRun(user, { kind: 'test', entry }, day);
  await fx.run(previewId);
  assert.equal(store.run(previewId).state, 'completed');
  assert.deepEqual(requests.map(request => request.url.pathname), [countPath, detailPath, detailPath, statsPath]);
  assert.equal(parseJson(requests.at(-1).body).items.length, 100);
  assert.equal(store.template(statsId).sample_run_id, previewId);
  assert.equal(store.template(detailId).sample_run_id, null);

  requests.length = 0;
  const jobId = service.saveJob(user, { name: 'Кластеры', format: 'csv', entries: [entry],
    schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } });
  const id = service.createRun(user, { kind: 'job', jobId }, day);
  assert.deepEqual(store.run(id).snapshot.order, [2, 1, 0]);
  await fx.run(id);
  const first = store.run(id);
  assert.equal(first.state, 'completed');
  assert.deepEqual(requests.map(request => request.url.pathname), [countPath, detailPath, detailPath, statsPath, statsPath]);
  assert.deepEqual(requests.slice(1, 3).map(request => request.url.searchParams.get('advertIds').split(',')), [ids.slice(0, 50), ids.slice(50)]);
  assert.ok(requests.slice(1, 3).every(request => [...request.url.searchParams.keys()].join() === 'advertIds'));
  assert.ok(requests.every(request => request.headers.authorization === 'fixture-advert-token'));
  assert.deepEqual(requests.slice(3).map(request => parseJson(request.body).items.length), [100, 2]);
  const expected = ids.flatMap(advertId => productIds.map(nmId => `{"advertId":${advertId},"nmId":${nmId}}`));
  assert.deepEqual(requests.slice(3).flatMap(request => parseJson(request.body).items.map(item => stringify(item))), expected);
  const result = JSON.parse(await fs.readFile(savedFile(first.progress.exportPath, first.progress.exportFiles, ' — результат.json'), 'utf8'));
  assert.equal(result.tables.length, 1);
  assert.equal(result.tables[0].rows, 102);
  assert.deepEqual(Object.keys(result.sources), ['0']);
  assert.equal(store.dictionary(countId), undefined);
  assert.equal(store.dictionary(detailId), undefined);

  campaigns = ['100', '999'];
  productIds = ['77'];
  requests.length = 0;
  store.scheduleJob(jobId, day, null, null);
  const queued = [];
  await service.startScheduled(new Date(2026, 10, 21, 9).valueOf(), runId => queued.push(runId));
  await fx.run(queued[0]);
  assert.deepEqual(requests.map(request => request.url.pathname), [countPath, detailPath, statsPath]);
  assert.deepEqual(JSON.parse(requests.at(-1).body),
    { from: '2026-11-19', to: '2026-11-20', items: [{ advertId: 100, nmId: 77 }, { advertId: 999, nmId: 77 }] });
  assert.deepEqual(store.run(id).snapshot.sources[0].resolved.items.map(item => stringify(item)), expected);
});

test('медиакампании запрашиваются по одному ID и сохраняются вместе с баннерами', async t => {
  const listPath = '/adv/v1/adverts';
  const detailPath = '/adv/v1/advert';
  const fx = await fixture(t, request => {
    if (request.url.pathname === listPath) {
      return { body: '[{"advertId":23569},{"advertId":24680},{"advertId":25791},{"advertId":23569}]' };
    }
    const advertId = Number(request.url.searchParams.get('id'));
    if (advertId === 24680) return { status: 204 };
    const items = advertId === 23569 ? [{ id: 68080, cpm: 0 }, { id: 68081, cpm: 351 }] : [];
    return { body: JSON.stringify({ advertId, extended: { expenses: 10000 }, items }) };
  });
  const { service, store, user, requests } = fx;
  const template = { connectionId: 'wildberries', endpointId: 'marketplace', method: 'GET' };
  const listId = service.saveDraft(user, stringify({ ...template, name: 'Список медиакампаний',
    path: listPath, response: { rows: '$' } }));
  service.publish(user, listId);
  const details = { ...template, name: 'Медиакампании', path: detailPath, response: {
    rows: '$', singleObject: true, allowNoContent: true,
    columns: [{ path: 'advertId', name: 'ID кампании' }, { path: 'extended.expenses', name: 'Расходы' }],
    tables: [{ name: 'Баннеры', path: 'items', columns: [
      { path: '$parent.advertId', name: 'ID кампании' }, { path: 'id', name: 'ID баннера' }, { path: 'cpm', name: 'CPM' },
    ] }],
  } };
  const detailId = service.saveDraft(user, stringify({ ...details, parameters: [{
    name: 'id', where: 'query', type: 'array', items: { type: 'integer', min: 1 }, required: true, batchSize: 1, encoding: 'csv',
    reference: { templateId: listId, mode: 'all', refresh: 'run', path: 'advertId' },
  }] }));
  service.publish(user, detailId);

  const jobId = service.saveJob(user, { name: 'Медиа', format: 'xlsx', entries: [{ templateId: detailId }] });
  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  assert.deepEqual(requests.map(({ url }) => url.pathname + url.search),
    [listPath, `${detailPath}?id=23569`, `${detailPath}?id=24680`, `${detailPath}?id=25791`]);
  assert.ok(requests.every(request => request.method === 'GET' && request.body === ''));
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.equal(run.progress.sources[0].rows, 2);
  const files = await fs.readdir(run.progress.exportPath);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(path.join(run.progress.exportPath, files.find(filename => filename.endsWith('.xlsx'))));
  const campaigns = book.getWorksheet('Медиакампании');
  assert.deepEqual(campaigns.getSheetValues().slice(2), [[, 23569, 10000], [, 25791, 10000]]);
  const banners = book.getWorksheet('Баннеры');
  assert.deepEqual(banners.getSheetValues().slice(2), [[, 23569, 68080, 0], [, 23569, 68081, 351]]);
});

test('статистика WB Медиа передаёт корневой массив с датами и сохраняет ID кампании', async t => {
  const listPath = '/adv/v1/adverts';
  const statsPath = '/adv/v1/stats';
  const fx = await fixture(t, request => {
    if (request.url.pathname === listPath) return { body: '[{"advertId":23569},{"advertId":24680},{"advertId":23569}]' };
    const [{ id, dates }] = JSON.parse(request.body);
    const response = id === 23569 ? [{ dates, stats: [{ item_id: 68080, views: 30, clicks: 0 }] }]
      : [{ advertId: id, error: 'Кампания не найдена' }];
    return { body: JSON.stringify(response) };
  });
  const { service, store, user, requests } = fx;
  const connection = { connectionId: 'wildberries', endpointId: 'marketplace' };
  const listId = service.saveDraft(user, stringify({ ...connection, name: 'Список медиакампаний',
    method: 'GET', path: listPath, response: { rows: '$' } }));
  service.publish(user, listId);
  const dates = { type: 'array', items: { type: 'date', required: true }, required: true, minItems: 1 };
  const campaigns = { name: 'campaigns', where: 'body', key: '$', type: 'array', required: true, minItems: 1, batchSize: 1,
    items: { type: 'object', properties: { id: { type: 'integer', required: true }, dates } } };
  const config = { ...connection, name: 'Статистика медиа', method: 'POST', path: statsPath, parameters: [campaigns], response: {
    rows: '$', requestFields: { campaignId: 'campaigns.0.id' },
    columns: [{ path: 'request.campaignId', name: 'ID кампании' }, { path: 'error', name: 'Ошибка' }],
    tables: [{ name: 'Баннеры', path: 'stats', columns: [
      { path: '$parent.request.campaignId', name: 'ID кампании' }, { path: 'item_id', name: 'ID баннера' },
      { path: 'views', name: 'Просмотры' }, { path: 'clicks', name: 'Клики' },
    ] }],
  } };
  const templateId = service.saveDraft(user, stringify(config));
  const previewId = service.createRun(user, { kind: 'test', entry: { templateId,
    values: '{"campaigns":[{"id":23569,"dates":["2026-11-19",{"daysFromRun":-1}]}]}' } }, new Date(2026, 10, 21, 12).getTime());
  await fx.run(previewId);
  assert.equal(store.run(previewId).state, 'completed');
  assert.deepEqual(JSON.parse(requests[0].body), [{ id: 23569, dates: ['2026-11-19', '2026-11-20'] }]);
  assert.equal(JSON.parse((await service.testSample(user, templateId)).text)[0].request, undefined);

  const linked = { ...campaigns, reference: {
    templateId: listId, mode: 'all', refresh: 'run', fields: { id: 'advertId', dates: '$input.dates' },
  } };
  const form = { ...dates, name: 'dates', where: 'input' };
  assert.throws(() => service.saveDraft(user, stringify({ ...config, parameters: [linked] })), /параметр формы/);
  assert.throws(() => service.saveDraft(user, stringify({ ...config, parameters: [form, { ...linked, batchSize: 100 }] })), /batchSize 1/);
  assert.throws(() => service.saveDraft(user, stringify({ ...config, parameters: [campaigns, { ...form, where: 'body' }] })),
    /единственным параметром тела/);
  service.saveDraft(user, stringify({ ...config, id: templateId, parameters: [form, linked] }));
  service.publish(user, templateId);
  requests.length = 0;

  const jobId = service.saveJob(user, { name: 'Медиа', format: 'xlsx', entries: [{ templateId,
    values: '{"dates":[{"daysFromRun":-2},{"daysFromRun":-1}]}' }] });
  const runId = service.createRun(user, { kind: 'job', jobId }, new Date(2026, 10, 22, 12).getTime());
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.deepEqual(requests.map(request => request.url.pathname), [listPath, statsPath, statsPath]);
  assert.deepEqual(requests.slice(1).map(request => JSON.parse(request.body)),
    [23569, 24680].map(id => [{ id, dates: ['2026-11-20', '2026-11-21'] }]));
  assert.ok(requests.slice(1).every(request => request.method === 'POST' && request.headers['content-type'] === 'application/json'));
  const files = await fs.readdir(run.progress.exportPath);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(path.join(run.progress.exportPath, files.find(filename => filename.endsWith('.xlsx'))));
  assert.equal(book.getWorksheet('Статистика медиа').getCell('B3').value, 'Кампания не найдена');
  assert.deepEqual(book.getWorksheet('Баннеры').getRow(2).values.slice(1), [23569, 68080, 30, 0]);
});

test('fullstats отбирает статусы до разворота кампаний и делит ID и даты', async t => {
  const date = new Date(2026, 10, 2, 12).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: date });
  const listPath = '/adv/v1/promotion/count';
  const statsPath = '/adv/v3/fullstats';
  const ids = Array.from({ length: 51 }, (_, index) => index + 1);
  let includeEligible = true;
  const fx = await fixture(t, request => {
    if (request.url.pathname === listPath) {
      const groups = [{ status: 4 }, { status: 8, advert_list: [{ advertId: 100 }] }];
      if (includeEligible) groups.push(
        { status: 7, advert_list: ids.slice(0, 25).map(advertId => ({ advertId })) },
        { status: 9, advert_list: ids.slice(25, 50).map(advertId => ({ advertId })) },
        { status: 11, advert_list: [{ advertId: 51 }, { advertId: 1 }] },
      );
      return { body: JSON.stringify({ adverts: groups }) };
    }
    const date = request.url.searchParams.get('beginDate');
    return { body: JSON.stringify(request.url.searchParams.get('ids').split(',').map(id => ({
      advertId: Number(id), views: 25, days: [{ date, views: 25 }],
    }))) };
  });
  const { service, store, user, requests } = fx;
  const [listId] = installAdvertising(fx);
  const { connectionId, endpointId } = store.template(listId).published;
  const templateId = service.saveDraft(user, stringify({ connectionId, endpointId, name: 'Статистика кампаний WB',
    method: 'GET', path: statsPath, parameters: [
      { name: 'ids', where: 'query', type: 'array', items: { type: 'integer', min: 1 }, required: true, batchSize: 50, encoding: 'csv',
        reference: { templateId: listId, mode: 'all', refresh: 'run', expand: 'advert_list', path: 'advertId',
          filter: { path: 'status', values: [7, 9, 11] } } },
      { name: 'beginDate', where: 'query', type: 'date', required: true },
      { name: 'endDate', where: 'query', type: 'date', required: true },
    ], period: { from: 'beginDate', to: 'endDate', daysPerRequest: 31 }, response: {
      rows: '$', requestFields: { beginDate: 'beginDate', endDate: 'endDate' },
      columns: [{ path: 'advertId', name: 'ID кампании' }, { path: 'request.beginDate', name: 'Начало' },
        { path: 'request.endDate', name: 'Конец' }],
      tables: [{ name: 'По дням', path: 'days', columns: [
        { path: '$parent.advertId', name: 'ID кампании' }, { path: 'date', name: 'Дата' },
      ] }],
    } }));
  service.publish(user, templateId);
  const jobId = service.saveJob(user, { name: 'Статистика', format: 'xlsx', entries: [{ templateId,
    values: '{"beginDate":{"daysFromRun":-32},"endDate":"2026-11-02"}' }] });
  const runId = service.createRun(user, { kind: 'job', jobId }, date);
  await fx.run(runId);
  assert.deepEqual(requests.map(({ url }) => url.pathname), [listPath, statsPath, statsPath, statsPath, statsPath]);
  assert.ok(requests.every(request => request.method === 'GET' && request.body === ''));
  assert.deepEqual(requests.slice(1).map(({ url }) => Object.fromEntries(url.searchParams)),
    [ids.slice(0, 50), [51]].flatMap(batch => [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-02']]
      .map(([beginDate, endDate]) => ({ ids: batch.join(','), beginDate, endDate }))));
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.equal(run.progress.sources[0].rows, 102);
  const files = await fs.readdir(run.progress.exportPath);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(path.join(run.progress.exportPath, files.find(filename => filename.endsWith('.xlsx'))));
  const main = book.getWorksheet('Статистика кампаний WB');
  assert.deepEqual(main.getRow(2).values.slice(1), [1, '2026-10-01', '2026-10-31']);
  assert.deepEqual(main.getRow(52).values.slice(1), [1, '2026-11-01', '2026-11-02']);
  assert.equal(book.getWorksheet('По дням').rowCount, 103);

  requests.length = 0;
  includeEligible = false;
  const emptyId = service.createRun(user, { kind: 'job', jobId }, date);
  await fx.run(emptyId);
  assert.deepEqual(requests.map(({ url }) => url.pathname), [listPath]);
  assert.match(store.run(emptyId).progress.sources[0].warning, /HTTP-запрос пропущен/);
});

test('«Свод РК» объединяет три запроса и суммирует кампании по брендам и частям периода', async t => {
  const oldArticle = '9223372036854775807';
  const ids = [1, 2, 3, 4, 5];
  const metrics = multiplier => ({ views: multiplier * 10, clicks: multiplier * 2, atbs: multiplier * 3,
    orders: multiplier * 2, canceled: multiplier, sum: multiplier * 1.25, sum_price: multiplier * 10.5 });
  const details = new Map([
    [1, [{ nmId: 999, ...metrics(0), views: 1 }]],
    [2, [{ nmId: 998, ...metrics(2) }]],
    [3, [{ nmId: 11, ...metrics(2) }, { nmId: 20, ...metrics(3) }]],
  ]);
  const fx = await fixture(t, request => {
    if (request.url.pathname === '/adv/v1/promotion/count') {
      return { body: JSON.stringify({ adverts: [{ status: 9, advert_list: ids.map(advertId => ({ advertId })) }] }) };
    }
    if (request.url.pathname === '/api/advert/v3/adverts') {
      return { body: JSON.stringify({ adverts: [
        { advertId: '1', nms: [{ nmId: oldArticle }, { nmId: 11 }, { nmId: 11 }] },
        { advertId: 2, nms: [{ nmId: 11 }] },
        { advertId: 3, nms: [{ nmId: 11 }, { nmId: 20 }] },
        { advertId: 4, nms: [{ nmId: 30 }] },
        { advertId: 5, nms: [{ nmId: 11 }, { nmId: 20 }] },
      ] }) };
    }
    if (request.url.pathname === FUNNEL_PATH) {
      return { body: `{"data":{"products":[{"product":{"nmId":${oldArticle},"brandName":"Альфа"}},` +
        '{"product":{"nmId":11,"brandName":"Альфа"}},{"product":{"nmId":20,"brandName":"Бета"}}]}}' };
    }
    const date = request.url.searchParams.get('beginDate');
    return { body: JSON.stringify(ids.map(advertId => ({
      advertId, currency: 'RUB', ...metrics(advertId === 3 ? 5 : advertId),
      days: [{ date, views: advertId * 10, apps: [{ appType: 64, nms: details.get(advertId) ?? [] }] }],
    }))) };
  });
  const { store, service, user, requests } = fx;
  const [listId, advertsId] = installAdvertising(fx);
  const { connectionId, endpointId } = store.template(advertsId).published;
  const statsId = service.saveDraft(user, stringify({ connectionId, endpointId, name: 'Статистика кампаний WB',
    method: 'GET', path: '/adv/v3/fullstats', parameters: [
      { name: 'ids', where: 'query', type: 'array', items: { type: 'integer' }, batchSize: 50, encoding: 'csv',
        reference: { templateId: listId, mode: 'all', refresh: 'run', expand: 'advert_list', path: 'advertId' } },
      { name: 'from', key: 'beginDate', where: 'query', type: 'date', required: true },
      { name: 'to', key: 'endDate', where: 'query', type: 'date', required: true },
    ], period: { from: 'from', to: 'to', daysPerRequest: 31 }, response: { rows: '$', deduplicateBy: 'advertId',
      columns: [{ path: 'advertId', name: 'ID кампании' }, { path: 'request.beginDate', name: 'Начало периода' }],
      tables: [{ name: 'Кампании по дням', path: 'days', columns: [
        { path: '$parent.advertId', name: 'ID кампании' }, { path: 'date', name: 'Дата' },
      ] }, { name: 'Средняя позиция', path: 'boosterStats' }],
    } }));
  const productsId = service.saveDraft(user, stringify({ connectionId: 'wildberries', endpointId: 'marketplace', name: 'Воронка',
    method: 'POST', path: FUNNEL_PATH, parameters: [{ name: 'selectedPeriod', where: 'body', type: 'object', properties: {
      start: { type: 'date', required: true }, end: { type: 'date', required: true },
    } }], response: { rows: 'data.products' } }));
  service.publish(user, statsId);
  service.publish(user, productsId);
  const job = { name: 'Реклама по брендам', format: 'xlsx', campaignReport: true, entries: [
    { templateId: productsId, values: '{"selectedPeriod":{"start":"2026-11-19","end":"2026-11-20"}}' },
    { templateId: statsId, values: '{"from":"2026-10-01","to":"2026-11-01"}' },
    { templateId: advertsId },
  ] };
  assert.throws(() => service.saveJob(user, { ...job, entries: job.entries.slice(1) }), /три шаблона/);
  assert.throws(() => service.saveJob(user, { ...job, entries: [{ templateId: productsId }, ...job.entries.slice(1)] }), /selectedPeriod/);
  const jobId = service.saveJob(user, job);
  assert.equal(store.processing(store.job(jobId).value.workbookProcessingId).scope, 'workbook');

  const oldJob = { ...job, id: 'legacy-campaign', schedule: { days: [1], time: '08:00' } };
  store.putJob(oldJob, user.id, false);
  store.scheduleJob(oldJob.id, 100, 200, 300);
  const oldRunId = service.createRun(user, { kind: 'job', jobId: oldJob.id });
  const upgraded = new Service(store, null);
  const migrated = store.job(oldJob.id);
  assert.deepEqual([migrated.schedule_cursor, migrated.pending_at, migrated.pending_slot], [100, 200, 300]);
  assert.deepEqual(migrated.value.entries, oldJob.entries);
  assert.deepEqual(migrated.value.schedule, oldJob.schedule);
  assert.equal(migrated.value.campaignReport, undefined);
  assert.ok(store.run(oldRunId).snapshot.campaignReport);
  assert.equal(store.run(oldRunId).snapshot.workbook, undefined);
  const migratedRecipe = store.processing(migrated.value.workbookProcessingId);
  assert.deepEqual(migratedRecipe.sources.map(source => source.templateId), [statsId, advertsId, productsId]);
  assert.equal(upgraded.workspace(user).processings.filter(item => item.id === migratedRecipe.id).length, 1);
  new Service(store, null);
  assert.equal(store.job(oldJob.id).value.workbookProcessingId, migratedRecipe.id);

  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.equal(run.progress.exportError, undefined);
  assert.equal(requests.filter(request => request.url.pathname === '/adv/v1/promotion/count').length, 1);
  assert.deepEqual(JSON.parse(requests.find(request => request.url.pathname === FUNNEL_PATH).body),
    { selectedPeriod: { start: '2026-11-19', end: '2026-11-20' } });
  assert.deepEqual(requests.filter(request => request.url.pathname === '/adv/v3/fullstats')
    .map(request => [request.url.searchParams.get('beginDate'), request.url.searchParams.get('endDate')]),
  [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-01']]);
  const files = await fs.readdir(run.progress.exportPath);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(path.join(run.progress.exportPath, files.find(filename => filename.endsWith('.xlsx'))));
  assert.deepEqual(book.worksheets.map(sheet => sheet.name), ['Статистика кампаний WB', 'Кампании по дням', 'Средняя позиция', 'Свод РК']);
  const main = book.worksheets[0];
  assert.deepEqual(main.getRow(1).values.slice(1), ['ID кампании', 'Начало периода', 'Артикул WB', 'Бренд']);
  assert.deepEqual(main.getRow(2).values.slice(1), [1, '2026-10-01', `${oldArticle}, 11`, 'Альфа']);
  assert.equal(main.rowCount, 11);
  assert.equal(book.getWorksheet('Кампании по дням').rowCount, 11);
  const summary = book.getWorksheet('Свод РК').getSheetValues().slice(2).map(row => row.slice(1));
  assert.deepEqual(summary, [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-01']].flatMap(([begin, end]) => [
    ['Альфа', begin, end, ...Object.values(metrics(5))],
    ['Бета', begin, end, ...Object.values(metrics(3))],
    ['Бренд не определён', begin, end, ...Object.values(metrics(4))],
    ['Несколько брендов', begin, end, ...Object.values(metrics(5))],
  ]));
  const requestCount = requests.length;
  const exportedAgain = await exportRun(store, run, 'xlsx');
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.readFile(savedFile(exportedAgain.path, exportedAgain.files, '.xlsx'));
  assert.deepEqual(reopened.getWorksheet('Свод РК').getSheetValues(), book.getWorksheet('Свод РК').getSheetValues());
  assert.equal(requests.length, requestCount);
});

test('обработка всей выгрузки соединяет сохранённые наборы и редактирует итоги и листы', async t => {
  const longId = '9223372036854775807';
  const sales = [
    { shop: 'WB', sku: parseJson(longId), amount: 5 }, { shop: 'WB', sku: longId, amount: 2 },
    { shop: 'WB', sku: 4, amount: 8 }, { shop: 'WB', sku: 5, amount: 10 }, { shop: 'WB', sku: 5 },
    { shop: 'WB', sku: 9, amount: 1 }, { shop: 'Ozon', sku: 5, amount: 4 },
  ];
  const dictionary = [
    { shop: 'WB', article: longId, brand: 'Альфа' }, { shop: 'WB', article: longId, brand: 'Альфа' },
    { shop: 'WB', article: 4, brand: 'Альфа' }, { shop: 'WB', article: 4, brand: 'Бета' },
    { shop: 'WB', article: 5, brand: 'Бета' }, { shop: 'Ozon', article: 5, brand: 'Гамма' },
  ];
  const fx = await fixture(t, request => ({ body: stringify({ rows: request.url.pathname === '/sales' ? sales : dictionary }) }));
  const { service, store, user } = fx;
  function publish(name, path) {
    const templateId = service.saveDraft(user, stringify({ name, path, method: 'GET', connectionId: 'wildberries',
      endpointId: 'marketplace', available: true, response: { rows: 'rows' } }));
    service.publish(user, templateId);
    return templateId;
  }
  const salesId = publish('Продажи', '/sales');
  const dictionaryId = publish('Товары', '/dictionary');
  const entries = [{ templateId: salesId }, { templateId: dictionaryId }];
  const job = { name: 'Заказы и товары', format: 'xlsx', entries };
  const jobId = service.saveJob(user, job);
  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  const config = { name: 'Свод продаж', scope: 'workbook', sources: [
    { alias: 'sales', templateId: salesId }, { alias: 'dictionary', templateId: dictionaryId },
  ], steps: [
    { type: 'join', input: 'sales', output: 'joined', right: 'dictionary', as: 'item', matches: 'unique', keys: [
      { left: 'shop', right: 'shop', type: 'text' }, { left: 'sku', right: 'article', type: 'integer' },
    ] },
    { type: 'group', input: 'joined', output: 'summary', keys: [{ path: 'item.brand', name: 'brand' }], metrics: [
      { name: 'total', op: 'sum', path: 'amount' }, { name: 'rows', op: 'count' },
      { name: 'articles', op: 'countDistinct', path: 'item.article' }, { name: 'minimum', op: 'min', path: 'amount' },
    ] },
  ], sheets: [
    { name: 'Заказы', input: 'joined', columns: [{ path: 'sku', name: 'Товар' }, { path: 'item.brand', name: 'Бренд' }] },
    { name: 'Итоги', input: 'summary', columns: ['brand', 'total', 'rows', 'articles', 'minimum'].map(path => ({ path, name: path })) },
  ] };
  const processingId = service.saveProcessing(user, config);
  assert.deepEqual(service.runSummary(user, runId).workbookChoices, [processingId]);
  assert.equal(service.processingRuns(user, undefined, config.sources)[0].rows, sales.length + dictionary.length);
  const preview = service.processingPreview(user, { ...config, runId });
  const result = await previewProcessing(store, run, preview.sourceIndex, preview.processing);
  const join = result.stages.find(stage => stage.alias === 'joined');
  assert.deepEqual([join.input, join.rows, join.unmatched, join.conflicts, join.errors], [7, 7, 2, 1, 0]);
  assert.deepEqual(result.sheets.map(sheet => [sheet.name, sheet.rows]), [['Заказы', 7], ['Итоги', 4]]);
  assert.equal(result.error, undefined);
  const strict = service.processingPreview(user, { ...config, runId,
    steps: [{ ...config.steps[0], missing: 'error' }, config.steps[1]] });
  assert.match((await previewProcessing(store, run, undefined, strict.processing)).error, /joined.*совпадение/);
  assert.throws(() => service.saveJob(user, { ...job, entries: [...entries, entries[1]], workbookProcessingId: processingId }), /номер источника/);
  service.saveJob(user, { ...job, id: jobId, workbookProcessingId: processingId });
  assert.throws(() => service.deleteProcessing(user, processingId), /Заказы и товары/);
  const planned = service.createRun(user, { kind: 'job', jobId });
  assert.deepEqual(store.run(planned).snapshot.workbook.bindings, { sales: 0, dictionary: 1 });
  service.saveProcessing(user, { ...config, id: processingId, sheets: [config.sheets[0], { ...config.sheets[1], name: 'Итоги продаж' }] });
  assert.equal(store.run(planned).snapshot.workbook.processing.sheets[1].name, 'Итоги');
  const override = service.processingFromRun(user, run, { workbook: true, processingId });
  const output = await exportRun(store, run, 'xlsx', override);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(savedFile(output.path, output.files, '.xlsx'));
  assert.deepEqual(book.worksheets.map(sheet => sheet.name), ['Заказы', 'Итоги продаж']);
  assert.equal(book.worksheets[0].getCell('A2').value, longId);
  const rows = book.getWorksheet('Итоги продаж').getSheetValues().slice(2).map(row => [row[1] ?? null, ...row.slice(2)]);
  assert.deepEqual(rows, [[null, 9, 2, 0, 1], ['Альфа', 7, 2, 1, 2], ['Бета', 10, 2, 1, 10], ['Гамма', 4, 1, 1, 4]]);
  assert.equal(fx.requests.length, 2);
});

test('цепочка обработок использует выбранный лист и сохраняет настройки запуска', async t => {
  const bigId = '9223372036854775807';
  const fx = await fixture(t, ({ url }) => ({ body: stringify({ rows: url.pathname === '/metrics' ? [
    { campaign: { id: parseJson(bigId) }, active: true, days: [{ clicks: 0, verified: false }, { clicks: 7, verified: true }] },
    { campaign: { id: 2 }, active: false, days: [{ clicks: 9, verified: true }] },
  ] : [{ id: bigId, brand: 'Альфа' }, { id: '2', brand: 'Бета' }] }) }));
  const { service, store, user, requests } = fx;
  function publish(name, path) {
    const id = service.saveDraft(user, stringify({ name, path, method: 'GET', connectionId: 'wildberries',
      endpointId: 'marketplace', available: true, response: { rows: 'rows' } }));
    service.publish(user, id);
    return id;
  }
  const metrics = publish('Метрики', '/metrics');
  const brands = publish('Бренды', '/brands');
  const testRun = service.createRun(user, { kind: 'test', entry: { templateId: metrics } });
  await fx.run(testRun);
  const base = { name: 'Отбор кампаний', folder: 'Реклама / Подготовка', templateId: metrics,
    steps: [{ type: 'filter', operator: 'equals', path: 'active', value: true }],
    columns: [{ path: 'campaign.id', name: 'Кампания' }, { path: 'days', name: 'Дни' }] };
  base.id = service.saveProcessing(user, base);
  const detail = { name: 'Строки по дням', scope: 'workbook', sources: [{ alias: 'filtered', processingId: base.id }], steps: [],
    sheets: [{ id: 'days', name: 'Дни', input: 'filtered', expand: 'days', separate: true, columns: [
      { path: '$parent.campaign/id', name: 'ID кампании' }, { path: 'clicks', name: 'Клики' }, { path: 'verified', name: 'Проверено' },
    ] }, { id: 'campaigns', name: 'Кампании', input: 'filtered', columns: [{ path: 'campaign/id', name: 'Кампания' }] }] };
  detail.id = service.saveProcessing(user, detail);
  assert.equal(store.processing(detail.id).sources[0].sheetId, 'result');
  const campaignPath = '/parent/campaign~1id';
  const summary = { name: 'Свод по брендам', scope: 'workbook', sources: [
    { alias: 'days', processingId: detail.id, sheetId: 'days' }, { alias: 'details', processingId: detail.id, sheetId: 'days' },
    { alias: 'brands', templateId: brands },
  ], steps: [
    { type: 'join', input: 'days', output: 'joined', right: 'brands', as: 'match', matches: 'first', missing: 'error',
      keys: [{ left: campaignPath, right: 'id', type: 'integer' }] },
    { type: 'group', input: 'joined', output: 'totals', keys: [{ path: 'match.brand', name: 'brand' }],
      metrics: [{ op: 'sum', path: 'clicks', name: 'total' }, { op: 'count', name: 'rows' }] },
  ], sheets: [
    { name: 'Итоги', input: 'totals', columns: ['brand', 'total', 'rows'].map(path => ({ path, name: path })) },
    { name: 'Детали', input: 'details', columns: [campaignPath, 'clicks', 'verified'].map(path => ({ path, name: path })) },
  ] };
  summary.id = service.saveProcessing(user, summary);
  const fields = await new ProcessingFieldLists(store).choices({ sources: summary.sources, alias: 'days' });
  assert.deepEqual(fields.choices.find(field => field.path === campaignPath), { path: campaignPath, types: ['int64', 'number'], label: 'ID кампании' });
  assert.ok(fields.choices.some(field => field.path === 'clicks' && field.label === 'Клики'));

  const job = { name: 'Реклама', format: 'xlsx', entries: [{ templateId: metrics }, { templateId: brands }], workbookProcessingId: summary.id };
  assert.throws(() => service.saveJob(user, { ...job, entries: [job.entries[1]] }), /Добавьте источник «filtered»/);
  assert.throws(() => service.saveJob(user, { ...job, entries: [...job.entries, job.entries[0]] }), /номер источника/);
  const jobId = service.saveJob(user, job);
  const usage = service.processingUsage(user, base.id);
  assert.deepEqual(usage.processings.map(({ name, indirect }) => [name, indirect]), [[detail.name, false], [summary.name, true]]);
  assert.deepEqual(usage.jobs.map(({ name, indirect }) => [name, indirect]), [[job.name, true]]);
  assert.throws(() => service.deleteProcessing(user, base.id), /Строки по дням.*Реклама/);
  assert.throws(() => service.saveProcessing(user, { ...detail, sources: [{ alias: 'filtered', processingId: summary.id,
    sheetId: store.processing(summary.id).sheets[0].id }] }), /Цикл обработок.*Строки по дням → Свод по брендам → Строки по дням/);

  const runId = service.createRun(user, { kind: 'job', jobId });
  service.saveProcessing(user, { ...base, steps: [{ ...base.steps[0], value: false }] });
  const renamed = { ...detail.sheets[0], name: 'Переименованный лист' };
  service.saveProcessing(user, { ...detail, sheets: [detail.sheets[1], renamed] });
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed', run.progress.exportError);
  assert.equal(requests.length, 3);
  assert.equal(service.processingRuns(user, undefined, summary.sources).find(item => item.runId === runId).rows, 4);
  const current = service.processingPreview(user, { ...summary, runId });
  const preview = await previewProcessing(store, run, undefined, current.processing, current.workbook);
  assert.deepEqual(JSON.parse(preview.sheets[0].samples[0]), { brand: 'Бета', total: 9, rows: 1 });

  const first = new ExcelJS.Workbook();
  await first.xlsx.readFile(savedFile(run.progress.exportPath, run.progress.exportFiles, '.xlsx'));
  assert.deepEqual(first.getWorksheet('Итоги').getRow(2).values.slice(1), ['Альфа', 7, 2]);
  assert.deepEqual(first.getWorksheet('Детали').getRow(2).values.slice(1), [bigId, 0, false]);
  const again = await exportRun(store, run, 'csv');
  assert.match(await fs.readFile(savedFile(again.path, again.files, '01-Итоги.csv'), 'utf8'), /Альфа,7,2/);
  assert.equal(requests.length, 3);
  assert.ok(!(await fs.readdir(path.join(store.root, 'data', 'runs', runId))).some(name => name.startsWith('processing-')));

  service.saveProcessing(user, { ...detail, sheets: [{ ...renamed, columns: renamed.columns.filter(column => column.path !== 'clicks') }] });
  assert.throws(() => service.processingPreview(user, { ...summary, runId }), /Свод по брендам.*нет поля «clicks»/);
  service.saveProcessing(user, { ...detail, sheets: [detail.sheets[1]] });
  assert.throws(() => service.createRun(user, { kind: 'job', jobId }), /доступный лист результата обработки «Строки по дням»/);
});

test('отгрузки Маркета получают список магазинов и подставляют по одному ID в путь каждой страницы', async t => {
  const largeId = '9223372036854775807';
  let shops = [41, parseJson(largeId), 41];
  const listPath = '/v2/campaigns';
  const shipmentPath = campaignId => `/v2/campaigns/${campaignId}/first-mile/shipments`;
  const fx = await fixture(t, ({ url }) => {
    if (url.pathname === listPath) return { body: stringify({ campaigns: shops.map(id => ({ id })) }) };
    const token = url.searchParams.get('pageToken');
    const next = url.pathname === shipmentPath(41) && !token ? 'page + 2' : undefined;
    return { body: stringify({ status: 'OK', result: { shipments: [{ status: 'CREATED' }], paging: { nextPageToken: next } } }) };
  });
  const { store, service, user, requests } = fx;
  const manual = service.source(user, { templateId: 'yandex-shipments', values: { campaignId: 41 } });
  const { id: ignored, ...definition } = manual.template;
  const { connectionId, endpointId } = definition;
  const listId = service.saveDraft(user, stringify({ connectionId, endpointId, name: 'Магазины Маркета',
    method: 'GET', path: listPath, response: { rows: 'campaigns' }, available: true }));
  service.publish(user, listId);
  const shipmentsId = service.saveDraft(user, stringify({ ...definition, name: 'Отгрузки всех магазинов',
    parameters: [{ name: 'campaignId', label: 'ID магазинов', where: 'path', type: 'array',
      items: { type: 'integer', min: 1 }, batchSize: 1, encoding: 'csv', minItems: 1,
      reference: { templateId: listId, mode: 'all', refresh: 'run', path: 'id' },
    }, ...definition.parameters.slice(1)],
    response: { ...definition.response, requestFields: { campaignId: 'campaignId.0' },
      columns: [{ path: 'request.campaignId', name: 'ID магазина' }] },
  }));
  service.publish(user, shipmentsId);
  const jobId = service.saveJob(user, { name: 'Магазины', format: 'csv', entries: [{ templateId: shipmentsId,
    values: { dateFrom: '2026-11-25', dateTo: '2026-11-25' } }] });

  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed');
  assert.equal(run.progress.exportError, undefined);
  assert.deepEqual(requests.map(({ method, url }) => [method, url.pathname, url.searchParams.get('pageToken')]), [
    ['GET', listPath, null], ['PUT', shipmentPath(41), null], ['PUT', shipmentPath(41), 'page + 2'], ['PUT', shipmentPath(largeId), null],
  ]);
  for (const request of requests.slice(1)) {
    assert.deepEqual(JSON.parse(request.body), { dateFrom: '2026-11-25', dateTo: '2026-11-25' });
  }
  const csv = await fs.readFile(savedFile(run.progress.exportPath, run.progress.exportFiles, '01-Отгрузки всех магазинов.csv'), 'utf8');
  assert.deepEqual(csv.trim().split('\r\n'), ['ID магазина', '41', '41', largeId]);

  const limiter = new LimitScheduler();
  const manualLimits = limiter.entries(manual, { campaignId: 41 }, {});
  const automaticLimits = limiter.entries(run.snapshot.sources[0], { campaignId: [41] }, {});
  assert.equal(manualLimits.length, 3);
  for (const [index, entry] of manualLimits.entries()) assert.equal(entry.state, automaticLimits[index].state);

  shops = [52];
  const another = service.createRun(user, { kind: 'job', jobId });
  await fx.run(another);
  assert.equal(store.run(another).state, 'completed');
  assert.deepEqual(requests.slice(4).map(request => request.url.pathname), [listPath, shipmentPath(52)]);
});

test('пустая цепочка пропускает HTTP-запросы, а частичная загрузка кампаний блокирует статистику', async t => {
  let mode = 'empty';
  const countPath = '/adv/v1/promotion/count';
  const detailPath = '/api/advert/v3/adverts';
  const fx = await fixture(t, request => {
    if (request.url.pathname === countPath) {
      const adverts = mode === 'empty' ? [] : [{ advert_list: Array.from({ length: 51 }, (_, i) => ({ advertId: i + 1 })) }];
      return { body: JSON.stringify({ adverts }) };
    }
    if (request.url.searchParams.get('advertIds') === '51') return { status: 403, body: '{}' };
    return { body: '{"adverts":[{"advertId":1,"nms":[{"nmId":10}]}]}' };
  });
  const { service, store, user, requests } = fx;
  const [, , statsId] = installAdvertising(fx);
  const jobId = service.saveJob(user, { name: 'Кластеры', format: 'csv', entries: [{
    templateId: statsId, values: '{"from":"2026-11-18","to":"2026-11-19"}',
  }] });
  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  const empty = store.run(runId);
  assert.equal(empty.state, 'completed');
  assert.match(empty.progress.sources[0].warning, /HTTP-запрос пропущен/);
  assert.deepEqual(requests.map(request => request.url.pathname), [countPath]);
  assert.ok(empty.progress.exportPath);
  assert.deepEqual(empty.progress.sources[0].requests, { done: 0, failed: 0, remaining: 0, exact: true });

  mode = 'partial';
  requests.length = 0;
  const blocked = service.createRun(user, { kind: 'job', jobId });
  await fx.run(blocked);
  const failed = store.run(blocked);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.progress.sources[1].state, 'partial');
  assert.match(failed.progress.sources[0].error, /из зависимого запроса/);
  assert.deepEqual(requests.map(request => request.url.pathname), [countPath, detailPath, detailPath]);
  assert.equal(failed.progress.exportPath, undefined);
});

test('обработка кластеров разворачивает dailyStats и пропускает пустые записи', async t => {
  const fx = await fixture(t, request => {
    if (request.url.pathname === '/adv/v1/promotion/count') return { body: '{"adverts":[{"advert_list":[{"advertId":10}]}]}' };
    if (request.url.pathname === '/api/advert/v3/adverts') return { body: '{"adverts":[{"advertId":10,"nms":[{"nmId":20}]}]}' };
    return { body: '{"items":[' +
      '{"advertId":10,"nmId":20},' +
      '{"advertId":10,"nmId":21,"dailyStats":[]},' +
      '{"advertId":10,"nmId":22,"dailyStats":null},' +
      '{"advertId":10,"nmId":9223372036854775807,"dailyStats":[' +
      '{"date":"2026-11-16","stat":{"clicks":0,"normQuery":"корм","spend":1.25}},' +
      '{"date":"2026-11-16","stat":{"clicks":1,"normQuery":"сухой корм","spend":0}}]},' +
      '{"advertId":10,"nmId":20,"dailyStats":[{"date":"2026-11-17","stat":{"orders":2}}]}' +
      ']}' };
  });
  const { service, store, user, requests } = fx;
  const [, , templateId] = installAdvertising(fx);
  const processingId = service.saveProcessing(user, { templateId, name: 'Кластеры по дням' });
  const entry = { templateId, values: '{"from":"2026-11-16","to":"2026-11-18"}' };
  const jobId = service.saveJob(user, { name: 'Исходная выгрузка', format: 'csv', entries: [entry] });
  const runId = service.createRun(user, { kind: 'job', jobId });
  await fx.run(runId);
  const stored = store.run(runId);
  const result = await exportRun(store, stored, 'xlsx', service.processingFromRun(user, stored, { source: 0, processingId }));
  assert.equal(requests.length, 3);
  const meta = JSON.parse(await fs.readFile(savedFile(result.path, result.files, ' — результат.json'), 'utf8'));
  assert.deepEqual(meta.tables, [{ name: 'Кластеры по дням', rows: 3 }]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(savedFile(result.path, result.files, '.xlsx'));
  const [sheet] = workbook.worksheets;
  assert.equal(sheet.rowCount, 4);
  assert.deepEqual(sheet.getRow(1).values.slice(1), CLUSTERS_COLUMNS.map(column => column.name));
  assert.deepEqual(sheet.getRow(2).values.slice(1, 4), [10, '9223372036854775807', '2026-11-16']);
  assert.deepEqual(sheet.getRow(3).values.slice(1, 4), [10, '9223372036854775807', '2026-11-16']);
  assert.deepEqual(sheet.getRow(4).values.slice(1, 4), [10, 20, '2026-11-17']);
  assert.equal(sheet.getCell('F2').value, 0);
  assert.equal(sheet.getCell('K3').value, 'сухой корм');
  assert.equal(sheet.getCell('N3').value, 0);
  assert.ok(await fs.stat(stored.progress.exportPath));

  const automaticJob = service.saveJob(user, { name: 'Обработанная выгрузка', format: 'csv',
    entries: [{ ...entry, processingId }] });
  const automaticId = service.createRun(user, { kind: 'job', jobId: automaticJob });
  await fx.run(automaticId);
  const automatic = store.run(automaticId);
  assert.equal(automatic.state, 'completed');
  const preview = await service.result(user, { runId: automaticId, source: 0, offset: 0 });
  assert.equal(preview.rows.length, 3);
  assert.equal(preview.rows[0].stat.normQuery, 'корм');
  assert.equal(preview.rows[1].stat.normQuery, 'сухой корм');
});

test('раскрытие папок сохраняется в базе отдельно для аккаунтов, разделов и подключений', async t => {
  const { service, store, user } = await fixture(t);
  const other = store.createUser('other-configurator', 'FixturePassword!234', 'configurator');
  const states = [
    [['job', '', false, 'Реклама'], true],
    [['job', '', false, 'Реклама/Своды'], false],
    [['job', '', false, 'Поставки/Своды'], true],
    [['processing', '', false, 'Реклама/Своды'], true],
    [['template', 'wildberries', false, 'Реклама/Своды'], false],
    [['template', 'wildberries', true, 'Реклама/Своды'], true],
    [['template', 'ozon', false, 'Реклама/Своды'], true],
  ];

  assert.deepEqual(service.workspace(user).folderStates, {});
  service.saveFolderState(user, { kind: 'job', path: 'Реклама', open: false });
  for (const [[kind, scope, archived, path], open] of states) {
    service.saveFolderState(user, { kind, scope, archived, path, open });
  }
  assert.deepEqual(service.workspace(other).folderStates, {});
  service.saveFolderState(other, { kind: 'template', scope: 'wildberries', path: 'Реклама / Своды', open: true });

  const reopened = new Store(store.root);
  try {
    const restarted = new Service(reopened);
    assert.deepEqual(restarted.workspace(user).folderStates, Object.fromEntries(states.map(([key, open]) => [JSON.stringify(key), open])));
    assert.deepEqual(restarted.workspace(other).folderStates, {
      [JSON.stringify(['template', 'wildberries', false, 'Реклама/Своды'])]: true,
    });
  } finally {
    reopened.close();
  }
});

test('папки обработок поддерживают вложенные пути и перенос обеих областей обработки', async t => {
  const { service, store, user } = await fixture(t);
  const other = store.createUser('processing-reader', 'FixturePassword!234', 'user');
  const folder = { kind: 'processing', path: 'Реклама / Своды' };
  assert.throws(() => service.saveFolder(other, folder), /настройщик/);
  service.saveFolder(user, folder);
  assert.ok(service.workspace(user).folders.some(item => item.kind === 'processing' && item.path === 'Реклама/Своды'));

  const source = { name: 'Строки заказов', templateId: 'wb-orders' };
  const workbook = {
    name: 'Вся книга заказов', scope: 'workbook', folder: 'Реклама / Своды',
    sources: [{ alias: 'orders', templateId: 'wb-orders' }], steps: [],
    sheets: [{ name: 'Заказы', input: 'orders', columns: [{ path: 'id', name: 'ID' }] }],
  };
  const sourceId = service.saveProcessing(user, source);
  const workbookId = service.saveProcessing(user, workbook);
  assert.equal(store.processing(sourceId).folder, '');
  service.saveProcessing(user, { ...source, id: sourceId, folder: ' Реклама / Своды ' });
  service.saveProcessing(user, { ...source, id: sourceId, name: 'Переименованная обработка' });
  assert.deepEqual(service.workspace(user).processings.map(item => [item.id, item.folder]), [
    [sourceId, 'Реклама/Своды'], [workbookId, 'Реклама/Своды'],
  ]);
  service.saveProcessing(user, { ...workbook, id: workbookId, folder: '' });
  assert.equal(store.processing(workbookId).folder, '');
});

test('удаление выгрузки сохраняет шаблон, обработку и запуски при обновлении базы', async t => {
  const fx = await fixture(t, () => ({ body: '{"data":{"products":[{"product":{"nmId":11},"statistic":' +
    '{"selected":{"period":{"start":"2026-11-18","end":"2026-11-19"}}}}]}}' }));
  const { service, store, user } = fx;
  const owner = store.createUser('export-owner', 'FixturePassword!234', 'user');
  const another = store.createUser('export-other', 'FixturePassword!234', 'user');
  const templateId = service.saveDraft(user, stringify({
    id: 'funnel-to-export', name: 'Воронка для выгрузки', folder: 'До перемещения', available: true,
    connectionId: 'wildberries', endpointId: 'marketplace', method: 'POST', path: FUNNEL_PATH,
    response: { rows: 'data.products' },
  }));
  service.publish(user, templateId);
  service.saveDraft(user, stringify({ ...store.template(templateId).draft, folder: 'Рабочие/Отчёты' }));
  assert.equal(service.workspace(owner).options.find(item => item.id === templateId).folder, 'Рабочие/Отчёты');

  const processingId = service.saveProcessing(user, { templateId, name: 'По периодам' });
  const options = { name: 'Карточки', format: 'csv', entries: [{ templateId, processingId }],
    schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' } };
  const jobId = service.saveJob(owner, options);
  const keptId = service.saveJob(owner, { ...options, name: 'Другая выгрузка', schedule: null });
  const runId = service.createRun(owner, { kind: 'job', jobId });

  store.db.exec('ALTER TABLE jobs DROP COLUMN deleted_at');
  const reopened = new Store(store.root);
  try {
    assert.equal(reopened.job(jobId).deleted_at, null);
    assert.equal(reopened.run(runId).job_id, jobId);
  } finally {
    reopened.close();
  }

  assert.throws(() => service.deleteJob(another, jobId), /недоступна/);
  const now = Date.now();
  store.scheduleJob(jobId, now - 86_400_000, now + 1000, now);
  service.deleteJob(owner, jobId);
  service.deleteJob(owner, jobId);
  assert.deepEqual(service.workspace(owner).jobs.map(job => job.id), [keptId]);
  assert.equal(store.job(jobId).pending_at, null);
  assert.equal(store.job(jobId).pending_slot, null);
  assert.throws(() => service.createRun(owner, { kind: 'job', jobId }), /недоступна/);
  assert.throws(() => service.saveJob(owner, { ...options, id: jobId }), /недоступна/);
  assert.equal(store.template(templateId).version, 1);
  assert.equal(store.processing(processingId).templateId, templateId);

  await fx.run(runId);
  const calls = [];
  await service.startScheduled(now + 86_400_000, id => calls.push(id));
  assert.deepEqual(calls, []);
  assert.equal(service.workspace(owner).runs.length, 1);
  const run = service.getRun(owner, runId);
  assert.equal(run.state, 'completed');
  assert.ok(await fs.stat(run.progress.exportPath));
});

test('редактируемые шаги показывают счётчики, образцы и ошибки на сохранённых данных', async t => {
  const fx = await fixture(t, () => ({ body: '{"orders":[' +
    '{"id":9223372036854775807,"details":[{"date":"2026-11-18","count":0},{"date":"некорректная дата","count":5}]} ,' +
    '{"id":5,"details":[]},{"id":8,"details":"ошибка"}],"next":0}' }));
  const { service, store, user } = fx;
  const runId = service.createRun(user, { kind: 'test', entry: { templateId: 'wb-orders' } });
  await fx.run(runId);
  const run = store.run(runId);
  const config = { name: 'Тест шагов', templateId: 'wb-orders', runId, source: 0, steps: [
    { type: 'filter', path: 'details', operator: 'arrayNotEmpty', onError: 'skip' },
    { type: 'expandArray', path: 'details', as: 'item' },
    { type: 'validate', checks: [{ path: 'item.date', kind: 'date' }], onError: 'skip' },
    { type: 'copy', fields: [{ from: 'id', to: 'id' }, { from: 'item.count', to: 'count' }] },
  ], columns: [{ path: 'id', name: 'Номер' }, { path: 'count', name: 'Количество' }] };
  assert.equal(service.processingRuns(user, 'wb-orders')[0].rows, 3);
  const { processing, sourceIndex } = service.processingPreview(user, config);
  const result = await previewProcessing(store, run, sourceIndex, processing);
  assert.equal(result.error, undefined);
  assert.equal(result.input.rows, 3);
  assert.deepEqual(result.stages.map(({ input, rows, errors }) => [input, rows, errors]), [
    [3, 1, 1], [1, 2, 0], [2, 1, 1], [1, 1, 0],
  ]);
  assert.deepEqual(JSON.parse(result.output.samples[0]), { 'Номер': '9223372036854775807', 'Количество': 0 });
  const saved = service.saveProcessing(user, config);
  const output = await exportRun(store, run, 'csv', service.processingFromRun(user, run, { processingId: saved, source: 0 }));
  const report = JSON.parse(await fs.readFile(savedFile(output.path, output.files, ' — результат.json'), 'utf8'));
  assert.equal(report.tables[0].rows, 1);

  const strict = service.processingPreview(user, { ...config, steps: config.steps.map(step => ({ ...step, onError: 'stop' })) });
  const stopped = await previewProcessing(store, run, sourceIndex, strict.processing);
  assert.match(stopped.error, /Шаг 3/);
  assert.throws(() => service.saveProcessing(user, { ...config, steps: [{ type: 'validate', checks: [] }] }), /Шаг 1/);
  assert.equal(fx.requests.length, 1);
});

test('календарный день читается из дат, ISO-времени и распространённых меток API', () => {
  const moscow = calendarFormatter('Europe/Moscow');
  const cases = [
    ['2020-02-02T14:30:30+03:00', '2020-02-02'],
    ['2025-01-01', '2025-01-01'],
    ['2022-05-04T07:56:29Z', '2022-05-04'],
    ['2024-12-31T21:00:00.123456Z', '2025-01-01'],
    ['2025-01-01T01:00:00+0700', '2024-12-31'],
    ['01.01.2025 09:30:00', '2025-01-01'],
    ['01-01-2025', '2025-01-01'],
    ['2025/01/01', '2025-01-01'],
    ['2025-01-01 09:30:00', '2025-01-01'],
    [1735678800, '2025-01-01'],
    ['1735678800000', '2025-01-01'],
    ['2024-02-29', '2024-02-29'],
  ];
  for (const [value, expected] of cases) assert.equal(calendarDate(value, moscow), expected, String(value));
  for (const value of [null, undefined, '', false, 12, '02/03/2025', '2025-02-29', '2025-02-30T12:00:00Z', '2025-01-01T13:02:60Z']) {
    assert.equal(calendarDate(value, moscow), undefined, String(value));
  }
});

test('фильтр дат использует сохранённый день запуска в обеих областях обработки', async t => {
  const timeZone = process.env.TZ;
  t.after(() => { if (timeZone === undefined) delete process.env.TZ; else process.env.TZ = timeZone; });
  const dates = ['2025-01-01', '2025-01-01T14:30:30+03:00', '2024-12-31T21:00:00Z', '2024-12-31T20:59:59Z',
    '2025-01-03T08:30:15Z', '2025-01-04', '2025-02-30', undefined, null];
  const fx = await fixture(t, ({ url }) => ({ body: JSON.stringify(url.searchParams.get('next') === '0'
    ? { orders: dates.map((date, index) => ({ id: index + 1, date })), next: 1 }
    : { orders: [], next: 0 }) }));
  const { service, store, user } = fx;
  const filter = { type: 'filter', path: 'date', valueType: 'date', operator: 'equals', value: { daysFromRun: 0 }, onError: 'skip' };
  const config = { name: 'Фильтр по датам', templateId: 'wb-orders', steps: [filter], columns: [{ path: 'id', name: 'ID' }] };
  const sourceProcessingId = service.saveProcessing(user, config);
  const jobId = service.saveJob(user, { name: 'Заказы за день', format: 'csv', entries: [{ templateId: 'wb-orders', processingId: sourceProcessingId }] });
  process.env.TZ = 'Europe/Moscow';
  const runId = service.createRun(user, { kind: 'job', jobId }, Date.parse('2024-12-31T21:30:00Z'));
  assert.deepEqual(store.run(runId).snapshot.calendar, { date: '2025-01-01', timeZone: 'Europe/Moscow' });

  process.env.TZ = 'UTC';
  await fx.run(runId);
  const run = store.run(runId);
  assert.equal(run.state, 'completed', run.progress.exportError);
  const outputCsv = result => fs.readFile(savedFile(result.path, result.files, '01-Фильтр по датам.csv'), 'utf8');
  const expectedCsv = '\ufeffID\r\n1\r\n2\r\n3\r\n';
  assert.equal(await outputCsv({ path: run.progress.exportPath, files: run.progress.exportFiles }), expectedCsv);
  async function inspect(step) {
    const form = service.processingPreview(user, { ...config, runId, source: 0, steps: [step] });
    return previewProcessing(store, run, form.sourceIndex, form.processing);
  }
  const cases = [
    ['equals', { daysFromRun: 0 }, '2025-01-01', [1, 2, 3]],
    ['notEquals', { daysFromRun: 0 }, '2025-01-01', [4, 5, 6]],
    ['after', { daysFromRun: 2 }, '2025-01-03', [6]],
    ['before', { daysFromRun: 0 }, '2025-01-01', [4]],
    ['equals', { daysFromRun: -1 }, '2024-12-31', [4]],
    ['equals', '2025-01-03', '2025-01-03', [5]],
  ];
  for (const [operator, value, comparisonDate, expected] of cases) {
    const preview = await inspect({ ...filter, operator, value });
    assert.equal(preview.error, undefined);
    assert.equal(preview.stages[0].comparisonDate, comparisonDate);
    assert.equal(preview.stages[0].errors, 3);
    assert.deepEqual(preview.output.samples.map(row => JSON.parse(row).ID), expected);
  }
  assert.match((await inspect({ ...filter, onError: 'stop' })).error, /Шаг 1.*корректная дата/);
  const json = await inspect({ ...filter, valueType: undefined, value: '2025-01-01' });
  assert.deepEqual(json.output.samples.map(row => JSON.parse(row).ID), [1]);
  assert.throws(() => service.saveProcessing(user, { ...config, steps: [{ ...filter, value: { daysFromRun: 0.5 } }] }), /целое смещение/);

  const workbookConfig = { name: 'Заказы позже выбранной даты', scope: 'workbook', sources: [{ alias: 'orders', templateId: 'wb-orders' }],
    steps: [{ ...filter, input: 'orders', output: 'filtered', operator: 'after', value: { daysFromRun: 2 } }],
    sheets: [{ name: 'Заказы', input: 'filtered', columns: config.columns }] };
  const workbookId = service.saveProcessing(user, workbookConfig);
  const workbook = service.processingFromRun(user, run, { workbook: true, processingId: workbookId });
  const preview = await previewProcessing(store, run, undefined, workbook.processing, workbook.workbook);
  assert.equal(preview.stages[1].comparisonDate, '2025-01-03');
  assert.deepEqual(preview.sheets[0].samples.map(row => JSON.parse(row).ID), [6]);
  const saved = await exportRun(store, run, 'xlsx', workbook);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(savedFile(saved.path, saved.files, '.xlsx'));
  assert.equal(book.getWorksheet('Заказы').getCell('A2').value, 6);
  assert.equal(book.getWorksheet('Заказы').rowCount, 2);

  service.saveProcessing(user, { ...config, id: sourceProcessingId, steps: [{ ...filter, value: { daysFromRun: 2 } }] });
  assert.equal(await outputCsv(await exportRun(store, run, 'csv')), expectedCsv);
  assert.equal(fx.requests.length, 2);
});

test('выбор полей по образцу учитывает вложенные записи, входы шагов и выходные колонки', async t => {
  let postings = [
    { posting_number: 'fixture-posting', products: [{ sku: 11 }, { sku: 12, offer_id: 'AB-12' }] },
    { posting_number: 'other-posting', optional: { lateField: true }, products: [] },
  ];
  const fx = await fixture(t, request => ({ body: stringify(request.url.pathname === '/v4/posting/fbs/list'
    ? { has_next: false, cursor: '', postings }
    : { data: { products: [{ product: { nmId: 11, brandName: 'Альфа' }, statistic: {
      selected: { openCount: 5, breakdown: [{ platforms: [{ code: 'app', views: 5 }] }] }, past: { orderSum: 20 },
    } }] } }) }));
  const { service, store, user } = fx;
  const postingTemplate = { name: 'Отправления Ozon', path: '/v4/posting/fbs/list', method: 'POST', connectionId: 'ozon', endpointId: 'seller',
    parameters: [{ name: 'since', where: 'body', type: 'datetime', default: '2026-11-24T21:00:00Z' }],
    response: { rows: 'postings' } };
  function publish(template) {
    const templateId = service.saveDraft(user, stringify(template));
    service.publish(user, templateId);
    return templateId;
  }
  const ozon = publish(postingTemplate);
  const wb = publish({ name: 'Воронка WB', path: FUNNEL_PATH, method: 'POST', connectionId: 'wildberries', endpointId: 'analytics',
    response: { rows: 'data.products' } });
  service.credentialSettings(user, { connectionId: 'wildberries', endpointId: 'analytics', profileId: 'default',
    environment: 'production', values: { token: 'fixture-token' } }, true);
  const fields = new ProcessingFieldLists(store);
  const pick = async context => (await fields.choices(context)).choices;
  const paths = choices => choices.map(choice => choice.path);
  async function testTemplate(templateId) {
    const runId = service.createRun(user, { kind: 'test', entry: { templateId } });
    await fx.run(runId);
    const run = store.run(runId);
    assert.equal(run.state, 'completed', run.progress.sources[0]?.error);
  }
  const noSample = await fields.choices({ templateId: ozon });
  assert.deepEqual(noSample.choices, []);
  assert.match(noSample.notices[0], /тест шаблона/);
  await testTemplate(ozon);
  await testTemplate(wb);

  const rows = await pick({ templateId: ozon });
  assert.deepEqual(paths(rows), ['$', 'posting_number', 'products', 'optional', 'optional.lateField']);
  assert.equal(JSON.stringify(rows).includes('fixture-posting'), false);
  assert.deepEqual(rows.find(item => item.path === 'products').types, ['array']);
  const expanded = { type: 'expandArray', input: 'postings', output: 'expanded', path: 'products', as: 'item' };
  assert.ok(paths(await pick({ templateId: ozon, steps: [expanded] })).includes('item.offer_id'));
  const sheet = { kind: 'column', path: 'products' };
  const sheetPaths = paths(await pick({ templateId: ozon, selection: sheet }));
  assert.ok(sheetPaths.includes('$item.offer_id'));
  assert.ok(sheetPaths.includes('$parent.posting_number'));
  assert.ok(paths(await pick({ templateId: ozon, selection: { kind: 'item', path: 'products' } })).includes('offer_id'));

  const sources = [{ alias: 'postings', templateId: ozon, requestFields: [{ path: 'since', name: 'begin' }] }, { alias: 'funnel', templateId: wb }];
  const join = { type: 'join', input: 'expanded', right: 'funnel', output: 'joined', as: 'campaign', matches: 'first' };
  const periods = { type: 'expandObjects', input: 'joined', output: 'periods', as: 'statistic', labelAs: 'periodType', variants: [
    { path: 'campaign.statistic.selected' }, { path: 'campaign.statistic.past' },
  ] };
  const grouped = { type: 'group', input: 'periods', output: 'summary', keys: [{ name: 'brand', path: 'campaign.product.brandName' }],
    metrics: [{ name: 'opens', op: 'sum', path: 'statistic.openCount' }] };
  const steps = [expanded, join, periods, grouped];
  assert.ok(paths(await pick({ sources, steps: [expanded], alias: 'expanded' })).includes('request.begin'));
  assert.deepEqual(paths(await pick({ sources, steps: [expanded], alias: 'funnel' })), paths(await pick({ templateId: wb })));
  const periodPaths = paths(await pick({ sources, steps, alias: 'periods' }));
  assert.ok(periodPaths.includes('statistic.openCount'));
  assert.ok(periodPaths.includes('statistic.orderSum'));
  assert.ok(periodPaths.includes('periodType'));
  assert.deepEqual(await pick({ sources, steps, alias: 'summary', selection: { kind: 'column' } }), [
    { path: '$', types: ['object'] }, { path: 'brand', types: ['string'] }, { path: 'opens', types: ['number'] },
  ]);
  const nestedPath = 'statistic.selected.breakdown.platforms';
  assert.ok(paths(await pick({ templateId: wb, selection: { kind: 'details' } })).includes(nestedPath));
  assert.deepEqual(paths(await pick({ templateId: wb, selection: { kind: 'detail', path: nestedPath } })), ['$', 'code', 'views']);
  publish({ ...store.template(wb).published, response: { rows: 'data.products.0', singleObject: true } });
  assert.ok(paths(await pick({ templateId: wb })).includes('product.brandName'));
  assert.equal(fx.requests.length, 2);

  postings = [{ latest: true }];
  await testTemplate(ozon);
  assert.deepEqual(paths(await pick({ templateId: ozon })), ['$', 'latest']);
  publish({ ...postingTemplate, id: ozon, response: { rows: 'missing' } });
  assert.match((await fields.choices({ templateId: ozon })).notices[0], /путь к строкам/);
  publish({ ...postingTemplate, id: ozon, path: '/new-endpoint' });
  assert.match((await fields.choices({ templateId: ozon })).notices[0], /другими настройками/);
});

test('архив шаблонов сохраняет связанные выгрузки, а удаление проверяет зависимости', async t => {
  const fx = await fixture(t, request => {
    if (request.url.pathname === '/adv/v1/promotion/count') return { body: '{"adverts":[{"advert_list":[{"advertId":1}]}]}' };
    if (request.url.pathname === '/api/advert/v3/adverts') return { body: '{"adverts":[{"advertId":1,"nms":[{"nmId":10}]}]}' };
    return { body: '{"items":[]}' };
  });
  const { service, store, user } = fx;
  const [first, middle, last] = installAdvertising(fx);
  const owner = store.createUser('template-viewer', 'FixturePassword!234', 'user');
  const processingId = service.saveProcessing(user, { templateId: last, name: 'Кластеры' });
  const job = { name: 'Статистика по расписанию', format: 'csv', entries: [
    { templateId: last, processingId, values: '{"from":"2026-11-18","to":"2026-11-19"}' },
  ] };
  const jobId = service.saveJob(owner, job);
  const usage = service.templateUsage(user, first);
  assert.equal(usage.jobs[0].name, job.name);
  assert.equal(usage.jobs[0].indirect, true);
  assert.equal(usage.processings[0].name, 'Кластеры');
  assert.equal(usage.templates.length, 2);
  assert.throws(() => service.templateUsage(owner, first), /настройщику/);
  assert.throws(() => service.deleteTemplate(user, first), /Шаблон используется/);
  assert.throws(() => service.deleteProcessing(user, processingId), /выгрузок/);

  const draftSource = service.saveDraft(user, JSON.stringify({ ...store.template(first).draft, id: undefined, name: 'Новый список' }));
  const middleDraft = store.template(middle).draft;
  service.saveDraft(user, JSON.stringify({ ...middleDraft, parameters: middleDraft.parameters.map(parameter =>
    parameter.reference ? { ...parameter, reference: { ...parameter.reference, templateId: draftSource } } : parameter) }));
  const draftUsage = service.templateUsage(user, draftSource);
  assert.deepEqual(draftUsage.jobs, []);
  assert.deepEqual(draftUsage.processings, []);
  assert.equal(draftUsage.templates.length, 2);
  assert.ok(draftUsage.templates.every(template => template.draftOnly));
  assert.throws(() => service.deleteTemplate(user, draftSource), /Шаблон используется/);

  store.db.exec('ALTER TABLE templates DROP COLUMN archived_at');
  const reopened = new Store(store.root);
  reopened.close();
  service.archiveTemplate(user, first, true);
  service.archiveTemplate(user, last, true);
  assert.equal(service.workspace(owner).options.find(option => option.id === first).archived, true);
  assert.throws(() => service.saveJob(owner, job), /Восстановите шаблон/);
  assert.throws(() => service.publish(user, first), /Восстановите шаблон/);
  assert.equal(service.saveJob(owner, { ...job, id: jobId }), jobId);
  const runId = service.createRun(owner, { kind: 'job', jobId });
  await fx.run(runId);
  assert.equal(store.run(runId).state, 'completed');
  assert.equal(fx.requests.length, 3);

  service.deleteJob(owner, jobId);
  service.deleteProcessing(user, processingId);
  service.deleteTemplate(user, last);
  service.deleteTemplate(user, middle);
  service.deleteTemplate(user, draftSource);
  service.archiveTemplate(user, first, false);
  service.deleteTemplate(user, first);
  assert.equal(store.template(last), null);
  assert.ok(store.run(runId).progress.exportPath);
  assert.ok(await fs.stat(store.run(runId).progress.exportPath));
});

test('разные периоды одной выгрузки выполняются по очереди, даже после перезапуска и изменения списка', async t => {
  const at = minute => new Date(2026, 11, 28, 8, minute).valueOf(); // Monday
  t.mock.timers.enable({ apis: ['Date'], now: at(-1) });
  const fx = await fixture(t, () => ({ body: '{"orders":[],"next":0}' }));
  const { store, service, user } = fx;
  const daily = { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00', lookbackDays: 14 };
  const weekly = { days: [1], time: '08:00', lookbackDays: 60 };
  const values = '{"limit":5,"dateFrom":"2026-12-01","dateTo":"2026-12-02"}';
  const spec = { name: 'История', format: 'xlsx', entries: [{ templateId: 'wb-orders', values }] };
  const id = service.saveJob(user, { ...spec, schedule: [daily, weekly] });
  const runs = [];
  async function tick(minute, scheduler = service) {
    t.mock.timers.setTime(at(minute));
    await scheduler.startScheduled(at(minute), key => runs.push(key));
  }
  await tick(0);
  assert.equal(runs.length, 1);
  assert.deepEqual(store.run(runs[0]).snapshot.sources[0].values, { limit: 5, dateFrom: '2026-12-14', dateTo: '2026-12-27' });
  assert.equal(store.job(id).pending_at, at(10));
  await tick(10);
  assert.equal(store.job(id).pending_at, at(20));
  await fx.run(runs[0]);
  service.saveJob(user, { ...spec, id, schedule: [weekly, daily, { days: [2], time: '10:00' }] });
  const reopened = new Store(store.root);
  try {
    await tick(19, new Service(reopened));
    assert.equal(runs.length, 1);
    await tick(20, new Service(reopened));
  } finally { reopened.close(); }
  assert.equal(runs.length, 2);
  assert.deepEqual(store.run(runs[1]).snapshot.sources[0].values, { limit: 5, dateFrom: '2026-10-29', dateTo: '2026-12-27' });
  const summary = service.runSummary(user, runs[1]);
  assert.equal(summary.scheduledFor, at(0));
  assert.equal(summary.lookbackDays, 60);
  await fx.run(runs[1]);
  assert.equal(fx.requests.length, 3); // 14 days followed by two 30-day batches
  await tick(21);
  assert.equal(runs.length, 2);
  assert.equal(store.job(id).value.entries[0].values, values);
  const manual = store.run(service.createRun(user, { kind: 'job', jobId: id }));
  assert.deepEqual(manual.snapshot.sources[0].values, JSON.parse(values));
});

test('пересечения с одинаковым периодом объединяются, удаление правила очищает только его ожидание', async t => {
  const at = (h, m = 0) => new Date(2026, 11, 28, h, m).valueOf();
  t.mock.timers.enable({ apis: ['Date'], now: at(7) });
  const { store, service, user } = await fixture(t);
  const a = { days: [1, 3], time: '08:00', intervalHours: 2, endTime: '12:00' };
  const b = { days: [1], time: '10:00' };
  const spec = { name: 'Склады', format: 'csv', entries: [{ templateId: 'wb-orders' }] };
  const id = service.saveJob(user, { ...spec, schedule: a });
  const runs = [];
  const tick = async now => {
    t.mock.timers.setTime(now);
    await service.startScheduled(now, key => runs.push(key));
  };
  await tick(at(8));
  service.saveJob(user, { ...spec, id, schedule: [a, b] });
  store.updateRun(runs[0], 'completed', {});
  await tick(at(10));
  assert.equal(store.job(id).pending_at, null);
  assert.equal(runs.length, 2);
  await tick(at(12));
  assert.equal(store.job(id).pending_slot, at(12));
  service.saveJob(user, { ...spec, id, schedule: a });
  assert.equal(store.job(id).pending_at, at(12, 10));
  store.updateRun(runs[1], 'completed', {});
  await tick(at(12, 10));
  assert.equal(runs.length, 3);
  service.saveJob(user, { ...spec, id, schedule: null });
  await tick(at(12, 10) + 7 * 86400000);
  assert.equal(runs.length, 3);
});

test('проверка периодов и перенос нескольких расписаний выключенными', async t => {
  const { service, user } = await fixture(t);
  const target = await fixture(t);
  const a = { days: [1], time: '06:30', lookbackDays: 14 };
  const b = { days: [2, 4], time: '08:15', intervalHours: 4 };
  assert.throws(() => validateSchedule([]), /Добавьте/);
  assert.throws(() => validateSchedule([a, { ...a, days: [1, 1] }]), /повторяются/);
  for (const lookbackDays of [0, -1, 1.5, '7', null, 36601]) {
    assert.throws(() => validateSchedule([b, { ...a, lookbackDays }]), /предыдущих дней/);
  }
  const spec = { name: 'Воронка', format: 'csv', schedule: [a, b] };
  const templateId = service.saveDraft(user, JSON.stringify({ name: 'Без периода', connectionId: 'wildberries',
    endpointId: 'marketplace', method: 'GET', path: '/test', available: true, response: { rows: 'items' } }));
  service.publish(user, templateId);
  assert.throws(() => service.saveJob(user, { ...spec, entries: [{ templateId }] }), /период в шаблоне/);
  const jobId = service.saveJob(user, { ...spec, entries: [{ templateId: 'wb-orders' }] });
  const content = service.pack(user, { jobId });
  assert.deepEqual(target.service.previewImport(target.user, content, {}).jobs[0].schedule, spec.schedule);
  target.service.import(target.user, content, { publish: true });
  const [job] = target.store.jobs();
  assert.equal(job.value.schedule, null);
  assert.deepEqual(job.value.importedSchedule, spec.schedule);
  target.service.saveJob(target.user, { ...job.value, schedule: job.value.importedSchedule });
  assert.deepEqual(target.store.job(job.id).value.schedule, spec.schedule);
});

test('старая база с отложенным запуском сохраняет его при добавлении второго расписания', async t => {
  const { store, service, user } = await fixture(t);
  const rule = { days: [1], time: '10:00' };
  const id = service.saveJob(user, { name: 'Старая', format: 'xlsx', entries: [{ templateId: 'wb-orders' }], schedule: rule });
  store.scheduleJob(id, 100, 200, 100);
  store.db.exec('ALTER TABLE jobs DROP COLUMN schedule_states');
  const upgraded = new Store(store.root);
  try {
    const saved = upgraded.job(id);
    assert.deepEqual(saved.value.schedule, rule);
    new Service(upgraded).saveJob(user, { ...saved.value, schedule: [rule, { days: [2], time: '11:00' }] });
    const job = upgraded.job(id);
    assert.equal(job.pending_at, 200);
    assert.deepEqual(job.schedule_states[0], { cursor: 100, pendingAt: 200, pendingSlot: 100 });
    assert.equal(job.schedule_states[1].pendingAt, null);
  } finally { upgraded.close(); }
});

test('воронка за 14 полных дней с другими именами дат разбивается по суткам и проверяется при публикации', async t => {
  const { service, store, user } = await fixture(t);
  const definition = dailyTemplate('beginDate', 'endDate');
  const templateId = service.saveDraft(user, stringify(definition));
  service.publish(user, templateId);
  const schedule = { days: [1], time: '08:00', lookbackDays: 14 };
  const values = '{"beginDate":"2026-10-31","endDate":"2026-10-31","sku":9223372036854775807}';
  const id = service.saveJob(user, { name: 'Воронка', format: 'csv', schedule, entries: [{ templateId, values }] });
  const now = new Date(2027, 0, 4, 8).valueOf();
  store.scheduleJob(id, now - 1, null, null);
  const runs = [];
  await service.startScheduled(now, key => runs.push(key));
  const source = store.run(runs[0]).snapshot.sources[0];
  const parts = [...batches(source, source.values)];
  assert.equal(parts.length, 14);
  assert.equal(parts[0].beginDate, '2026-12-21');
  assert.equal(parts.at(-1).endDate, '2027-01-03');
  assert.ok(parts.every(item => item.beginDate === item.endDate && String(item.sku) === '9223372036854775807'));
  service.saveDraft(user, stringify({ ...definition, id: templateId, period: { ...definition.period, maxDays: 7 } }));
  assert.match(service.previewPublish(user, templateId).jobs[0].issues[0], /Расписание 1.*7/);
});

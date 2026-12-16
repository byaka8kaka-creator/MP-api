const { object, readJson, stringify } = require('./json.cjs');
const { demand, folder, id, text, validateConnection, validateGraph, validateTemplate } = require('./model.cjs');
const { processingSteps, validateProcessing } = require('./processings.cjs');
const { validateWorkbook } = require('./workbook-processing.cjs');
const { processingSheets, workbookPlan } = require('./processing-plan.cjs');
const { validateSchedule } = require('./schedule.cjs');

const format = 'mp-api-config';

function jobValues(value) {
  const parsed = typeof value === 'string' ? readJson(value, 'Параметры запуска') : value ?? {};
  demand(object(parsed), 'Параметры запуска должны быть объектом.');
  return parsed;
}

function portableJob(value) {
  demand(Array.isArray(value.entries) && value.entries.length > 0 && value.entries.length <= 30, 'Выберите от 1 до 30 источников.');
  demand(['xlsx', 'csv'].includes(value.format), 'Выберите XLSX или CSV.');
  const entries = value.entries.map(item => {
    demand(object(item), 'Проверьте источники выгрузки.');
    const environment = item.environment ?? 'production';
    demand(['production', 'sandbox'].includes(environment), 'Выберите рабочую или тестовую среду.');
    return { templateId: id(item.templateId), environment, values: jobValues(item.values),
      ...(item.processingId ? { processingId: id(item.processingId) } : {}) };
  });
  return { id: id(value.id), name: text(value.name, 'название выгрузки'), folder: folder(value.folder), entries, format: value.format,
    schedule: validateSchedule(value.schedule ?? value.importedSchedule),
    ...(value.workbookProcessingId ? { workbookProcessingId: id(value.workbookProcessingId) } : {}),
    ...(value.campaignReport === true && !value.workbookProcessingId ? { campaignReport: true } : {}) };
}

function exportConfig(store, user, selection) {
  const templates = new Map();
  const connections = new Map();
  const processings = new Map();
  const jobs = [];
  let folders = [];
  function addConnection(connectionId) {
    if (connections.has(connectionId)) return connections.get(connectionId);
    const connection = store.connection(id(connectionId));
    demand(connection, 'Подключение отсутствует.');
    const config = validateConnection(connection);
    connections.set(connectionId, config);
    return config;
  }
  function addTemplate(templateId) {
    if (templates.has(templateId)) return templates.get(templateId);
    const record = store.template(id(templateId));
    demand(record, 'Шаблон запроса отсутствует.');
    const value = record.published ?? record.draft;
    const template = { ...validateTemplate(value, addConnection(value.connectionId)), published: Boolean(record.published) };
    templates.set(templateId, template);
    for (const { reference } of template.parameters) if (reference) addTemplate(reference.templateId);
    return template;
  }
  function addProcessing(processingId) {
    if (processings.has(processingId)) return processings.get(processingId);
    const config = store.processing(id(processingId));
    demand(config, 'Обработка отсутствует.');
    const processing = { ...config, steps: processingSteps(config) };
    processings.set(processingId, processing);
    if (processing.scope === 'workbook') {
      processing.sheets = processingSheets(processing);
      for (const source of processing.sources) {
        if (source.processingId) addProcessing(source.processingId);
        else addTemplate(source.templateId);
      }
    } else addTemplate(processing.templateId);
    return processing;
  }

  let root;
  if (selection.jobId) {
    const record = store.job(id(selection.jobId));
    demand(record && record.deleted_at === null && (record.owner === user.id || user.role === 'admin'), 'Выгрузка недоступна.');
    const job = portableJob(record.value);
    for (const entry of job.entries) {
      addTemplate(entry.templateId);
      if (entry.processingId) addProcessing(entry.processingId);
    }
    if (job.workbookProcessingId) addProcessing(job.workbookProcessingId);
    jobs.push(job);
    root = { kind: 'job', id: job.id, name: job.name };
  } else if (selection.processingId) {
    const processing = addProcessing(selection.processingId);
    root = { kind: 'processing', id: processing.id, name: processing.name };
  } else if (selection.templateId) {
    const template = addTemplate(selection.templateId);
    root = { kind: 'template', id: template.id, name: template.name };
  } else {
    const connection = addConnection(selection.connectionId);
    for (const record of store.templates()) {
      if (!record.archived_at && (record.published ?? record.draft).connectionId === connection.id) addTemplate(record.id);
    }
    folders = store.folders().filter(item => item.kind === 'template' && item.scope === connection.id)
      .map(item => ({ connectionId: connection.id, path: item.path }));
    root = { kind: 'connection', id: connection.id, name: connection.name };
  }
  return { format, version: 2, origin: store.packageOrigin(), root, connections: [...connections.values()],
    templates: [...templates.values()], processings: [...processings.values()], jobs, folders };
}

function packageItems(items, maximum, normalize) {
  demand(Array.isArray(items) && items.length <= maximum, 'Проверьте состав пакета настроек.');
  const byId = new Map();
  for (const value of items) {
    demand(object(value), 'Проверьте записи в пакете.');
    const key = id(value.id);
    demand(!byId.has(key), 'Идентификаторы в пакете повторяются.');
    byId.set(key, normalize(value));
  }
  return byId;
}

function dependencyOrder(items, references, label) {
  const visiting = new Set();
  const ordered = new Map();
  function visit(key) {
    if (ordered.has(key)) return;
    const item = items.get(key);
    demand(item, `В пакете отсутствует ${label} «${key}».`);
    demand(!visiting.has(key), `В пакете обнаружен цикл зависимостей у «${item.name}».`);
    visiting.add(key);
    for (const dependency of references(item)) visit(dependency);
    visiting.delete(key);
    ordered.set(key, item);
  }
  for (const key of items.keys()) visit(key);
  return ordered;
}

function readConfig(raw) {
  const document = readJson(raw, 'Пакет');
  demand(object(document) && document.format === format && [1, 2].includes(document.version), 'Формат пакета не поддерживается.');
  const legacy = document.version === 1;
  const origin = legacy ? 'legacy' : id(document.origin);
  const connections = packageItems(document.connections, 100, validateConnection);
  const templates = packageItems(document.templates, 1000, value => {
    const connection = connections.get(value.connectionId);
    demand(connection, 'В пакете отсутствует подключение шаблона.');
    return { ...validateTemplate(value, connection), published: legacy || value.published === true };
  });
  for (const item of templates.values()) validateGraph(item, templates);
  const processings = packageItems(legacy ? [] : document.processings ?? [], 1000, value => {
    demand([undefined, 'source', 'workbook'].includes(value.scope), 'Проверьте область обработки.');
    const config = value.scope === 'workbook' ? validateWorkbook(value) : validateProcessing(value, templates.get(value.templateId));
    return { ...config, folder: folder(value.folder) };
  });
  for (const processing of processings.values()) {
    if (processing.scope !== 'workbook') continue;
    const plan = workbookPlan(processing, key => processings.get(key));
    demand(plan.templateIds.every(key => templates.has(key)), `В пакете отсутствует шаблон для обработки «${processing.name}».`);
  }
  const jobs = packageItems(legacy ? [] : document.jobs ?? [], 1000, portableJob);
  const folders = legacy ? [] : document.folders ?? [];
  demand(Array.isArray(folders) && folders.length <= 4000, 'Проверьте папки в пакете.');
  const templateFolders = folders.map(item => {
    demand(object(item) && connections.has(item.connectionId), 'В пакете отсутствует подключение для папки.');
    return { connectionId: item.connectionId, path: folder(item.path) };
  });
  demand(connections.size || templates.size || processings.size || jobs.size, 'Пакет настроек пуст.');
  return { origin, version: document.version, connections, jobs, folders: templateFolders,
    templates: dependencyOrder(templates, item => item.parameters.flatMap(param => param.reference ? [param.reference.templateId] : []), 'шаблон'),
    processings: dependencyOrder(processings, item => item.sources?.flatMap(source => source.processingId ? [source.processingId] : []) ?? [], 'обработка') };
}

module.exports = { exportConfig, jobValues, portableJob, readConfig };

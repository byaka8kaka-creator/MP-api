const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { InputError, clone, object, stringify } = require('./json.cjs');
const { demand, id, validateConnection, validateGraph, validateTemplate } = require('./model.cjs');
const { portableJob, jobValues } = require('./config-package.cjs');
const { connectionChoice, connectionMatches, rebindTemplate } = require('./connection-mapping.cjs');
const { processingSteps, validateProcessing } = require('./processings.cjs');
const { validateWorkbook } = require('./workbook-processing.cjs');
const { processingSheets, workbookPlan } = require('./processing-plan.cjs');

const newConnection = '$new';

function connectionRows(store, pack, local = store.connections()) {
  const rows = [...pack.connections.values()].map(connection => {
    const definitions = [...pack.templates.values()].filter(item => item.connectionId === connection.id);
    const matches = local.filter(candidate => connectionMatches(connection, candidate, definitions));
    const linked = store.importedId('connection', pack.origin, connection.id, '');
    const suggested = matches.find(item => item.id === linked) ?? matches.find(item => item.id === connection.id);
    return { id: connection.id, name: connection.name, addresses: connection.endpoints.map(item => item.url),
      candidates: matches.map(candidate => connectionChoice(store, candidate)),
      selection: suggested?.id ?? (matches.length === 1 ? matches[0].id : matches.length === 0 ? newConnection : '') };
  });
  const duplicates = rows.filter(row => row.selection && row.selection !== newConnection &&
    rows.some(other => other !== row && other.selection === row.selection));
  for (const row of duplicates) if (row.id !== row.selection) row.selection = '';
  return rows;
}

function importOverview(store, pack) {
  return { version: pack.version, connections: connectionRows(store, pack),
    templates: [...pack.templates.values()].map(({ id, name, folder, published }) => ({ id, name, folder, published })),
    processings: [...pack.processings.values()].map(({ id, name, folder }) => ({ id, name, folder })),
    jobs: [...pack.jobs.values()].map(({ id, name, folder, schedule, entries }) => ({ id, name, folder, schedule,
      entries: entries.map(entry => ({ name: pack.templates.get(entry.templateId)?.name ?? entry.templateId,
        valuesJson: stringify(entry.values, null, 2) })) })) };
}

function uniqueName(name, names) {
  let title = name;
  for (let index = 2; names.has(title.toLocaleLowerCase('ru')); index++) {
    const suffix = ` (${index})`;
    title = name.slice(0, 160 - suffix.length) + suffix;
  }
  names.add(title.toLocaleLowerCase('ru'));
  return title;
}

function selectedValue(settings, key) {
  return settings && Object.hasOwn(settings, key) ? settings[key] : undefined;
}

function pickRecord(store, pack, kind, value, candidates, scope, options, sameName, reviewing) {
  const linked = store.importedId(kind, pack.origin, value.id, scope);
  const equals = item => isDeepStrictEqual(item.value, { ...value, id: item.id });
  const matches = candidates.filter(item => item.id === linked || item.id === value.id || sameName(item.value) || equals(item));
  const suggested = matches.find(item => item.id === linked) ?? matches.find(item => item.id === value.id) ??
    matches.find(equals) ?? (matches.length === 1 ? matches[0] : undefined);
  let choice = selectedValue(options.records?.[kind], value.id);
  demand(choice === undefined || object(choice) && ['use', 'update', 'copy'].includes(choice.action), 'Выберите действие импорта.');
  if (choice && choice.action !== 'copy' && !matches.some(item => item.id === choice.targetId)) {
    demand(reviewing, `Для «${value.name}» обновите проверку импорта и выберите объект.`);
    choice = undefined;
  }
  const action = choice?.action ?? (suggested ? 'use' : matches.length ? '' : 'copy');
  const existing = choice && action !== 'copy' ? matches.find(item => item.id === choice.targetId) : suggested;
  const targetId = action && action !== 'copy' ? existing.id : randomUUID();
  return { kind, id: value.id, name: value.name, folder: value.folder, scope, existing, targetId, action,
    candidates: matches.map(item => ({ id: item.id, name: item.value.name, folder: item.value.folder, same: equals(item) })) };
}

function reviewRow(row) {
  const { existing, scope, ...review } = row;
  return { ...review, targetId: row.action === 'copy' || !row.action ? null : row.targetId };
}

function effectiveProcessing(value) {
  if (value.scope === 'workbook') return { ...value, folder: value.folder ?? '', sheets: processingSheets(value) };
  const { type, scope, ...config } = value;
  return { ...config, folder: config.folder ?? '', steps: processingSteps(value) };
}

function planImport(store, user, pack, options = {}, reviewing = false) {
  demand(object(options), 'Проверьте параметры импорта.');
  const ownerId = options.ownerId ? id(options.ownerId) : user.id;
  demand(store.user(ownerId) && (ownerId === user.id || user.role === 'admin'), 'Выберите доступного владельца выгрузки.');
  const localConnections = store.connections();
  const connectionNames = new Set(localConnections.map(item => item.name.toLocaleLowerCase('ru')));
  const connections = new Map();
  const changes = { connections: [], templates: [], processings: [], jobs: [], folders: [] };
  const links = [];
  const preview = { connections: [], templates: [], processings: [], jobs: [], issues: [] };
  let unresolved = false;
  function remember(kind, incomingId, scope, targetId) {
    links.push([kind, pack.origin, incomingId, scope, targetId]);
  }
  function check(name, validate) {
    try { return validate(); }
    catch (error) {
      if (!reviewing || !(error instanceof InputError)) throw error;
      preview.issues.push(`${name}. ${error.message}`);
      return undefined;
    }
  }
  for (const row of connectionRows(store, pack, localConnections)) {
    const source = pack.connections.get(row.id);
    const choice = selectedValue(options.connections, source.id) ?? row.selection;
    demand(choice, `Выберите подключение для «${source.name}».`);
    const local = localConnections.find(item => item.id === choice && row.candidates.some(candidate => candidate.id === item.id));
    demand(choice === newConnection || local, `Подключение для «${source.name}» не совместимо с пакетом.`);
    const destination = local ?? validateConnection({ ...source, id: randomUUID(), name: uniqueName(source.name, connectionNames) });
    connections.set(source.id, destination);
    if (!local) changes.connections.push(destination);
    remember('connection', source.id, '', destination.id);
    preview.connections.push({ ...row, selection: choice, targetName: destination.name, action: local ? 'use' : 'copy' });
  }

  const localTemplates = store.templates();
  const drafts = new Map(localTemplates.map(item => [item.id, item.draft]));
  const published = new Map(localTemplates.filter(item => item.published).map(item => [item.id, item.published]));
  const templateIds = new Map();
  const updatedTemplates = new Set();
  const pendingVersions = new Map();
  for (const source of pack.templates.values()) {
    const destination = connections.get(source.connectionId);
    const rebound = rebindTemplate(source, pack.connections.get(source.connectionId), destination);
    demand(rebound, `Сопоставьте адрес и профиль шаблона «${source.name}».`);
    const parameters = rebound.parameters.map(param => param.reference ? {
      ...param, reference: { ...param.reference, templateId: templateIds.get(param.reference.templateId) },
    } : param);
    const config = clone(validateTemplate({ ...rebound, parameters }, destination));
    const pool = localTemplates.filter(item => item.draft.connectionId === destination.id &&
      (!item.published || item.published.connectionId === destination.id))
      .map(item => ({ id: item.id, value: item.published ?? item.draft, draft: item.draft, published: item.published }));
    const row = pickRecord(store, pack, 'template', config, pool, destination.id, options,
      value => value.name === config.name && value.folder === config.folder && value.method === config.method && value.path === config.path, reviewing);
    unresolved ||= !row.action;
    const definition = { ...config, id: row.targetId };
    const write = row.action !== 'use';
    const publish = options.publish === true && source.published && (write ||
      !row.existing.published && isDeepStrictEqual(row.existing.draft, definition)) &&
      !isDeepStrictEqual(published.get(row.targetId), definition);
    if (write || publish) {
      demand(!updatedTemplates.has(row.targetId), `Для шаблона «${config.name}» выберите отдельную копию.`);
      updatedTemplates.add(row.targetId);
      if (write) drafts.set(row.targetId, definition);
      if (publish) published.set(row.targetId, definition);
      if (write && !publish && !isDeepStrictEqual(published.get(row.targetId), definition)) {
        pendingVersions.set(row.targetId, (store.template(row.targetId)?.version ?? 0) + 1);
      }
      changes.templates.push({ value: definition, write, publish });
    }
    templateIds.set(source.id, row.targetId);
    remember('template', source.id, destination.id, row.targetId);
    preview.templates.push({ ...reviewRow(row), publish, published: published.has(row.targetId) });
  }
  for (const { value, write, publish } of changes.templates) {
    if (write) check(value.name, () => validateGraph(value, drafts));
    if (publish) check(value.name, () => validateGraph(value, published));
  }
  for (const item of pack.folders) changes.folders.push({ connectionId: connections.get(item.connectionId).id, path: item.path });

  const localProcessings = store.processings().map(effectiveProcessing);
  const processingIds = new Map();
  const recipes = new Map(localProcessings.map(item => [item.id, item]));
  const updatedProcessings = new Set();
  const template = key => published.get(key) ?? drafts.get(key);
  const recipe = key => recipes.get(key);
  for (const source of pack.processings.values()) {
    const config = source.scope === 'workbook' ? validateWorkbook({ ...source, sources: source.sources.map(item => item.processingId
      ? { ...item, processingId: processingIds.get(item.processingId) } : { ...item, templateId: templateIds.get(item.templateId) }) })
      : validateProcessing({ ...source, templateId: templateIds.get(source.templateId) }, template(templateIds.get(source.templateId)));
    config.folder = source.folder;
    const scope = config.scope === 'workbook' ? '' : config.templateId;
    const pool = localProcessings.filter(item => config.scope === 'workbook' ? item.scope === 'workbook' : item.templateId === config.templateId)
      .map(item => ({ id: item.id, value: item }));
    const row = pickRecord(store, pack, 'processing', config, pool, scope, options,
      item => item.name === config.name && item.folder === config.folder && config.scope !== 'workbook', reviewing);
    unresolved ||= !row.action;
    if (row.action !== 'use') {
      demand(!updatedProcessings.has(row.targetId), `Для обработки «${config.name}» выберите отдельную копию.`);
      const processing = { ...config, id: row.targetId };
      updatedProcessings.add(row.targetId);
      recipes.set(row.targetId, processing);
      changes.processings.push(processing);
    }
    processingIds.set(source.id, row.targetId);
    remember('processing', source.id, scope, row.targetId);
    preview.processings.push(reviewRow(row));
  }
  for (const key of processingIds.values()) {
    const processing = recipe(key);
    if (processing.scope === 'workbook') {
      check(processing.name, () => {
        const plan = workbookPlan(processing, recipe);
        demand(plan.templateIds.every(key => template(key)), 'Выберите доступные шаблоны для обработки.');
      });
    }
  }

  const localJobs = store.jobs(ownerId).map(({ id, value }) => ({ id, value: portableJob(value) }));
  const updatedJobs = new Set();
  for (const source of pack.jobs.values()) {
    const setup = selectedValue(options.jobs, source.id) ?? {};
    demand(object(setup) && (setup.values === undefined || Array.isArray(setup.values) && setup.values.length === source.entries.length),
      'Проверьте параметры источников выгрузки.');
    const directory = setup.directory ?? '';
    demand(typeof directory === 'string' && (!directory || path.isAbsolute(directory) && !directory.includes('\0')),
      'Укажите полный путь к папке сохранения.');
    const entries = source.entries.map((entry, index) => {
      const templateId = templateIds.get(entry.templateId);
      demand(templateId, `В пакете отсутствует шаблон для выгрузки «${source.name}».`);
      const processingId = entry.processingId && processingIds.get(entry.processingId);
      demand(!entry.processingId || processingId && recipe(processingId).templateId === templateId,
        `Выберите обработку соответствующего шаблона в выгрузке «${source.name}».`);
      return { ...entry, templateId, values: jobValues(setup.values?.[index] ?? entry.values), ...(processingId ? { processingId } : {}) };
    });
    const workbookProcessingId = source.workbookProcessingId && processingIds.get(source.workbookProcessingId);
    const required = new Set(entries.map(entry => entry.templateId));
    if (source.workbookProcessingId) {
      demand(recipe(workbookProcessingId)?.scope === 'workbook', `Выберите обработку всей выгрузки для «${source.name}».`);
      const bindings = check(source.name, () => workbookPlan(recipe(workbookProcessingId), recipe,
        entries.map(entry => ({ template: template(entry.templateId) }))));
      for (const key of bindings?.templateIds ?? []) required.add(key);
    }
    const config = { ...source, entries, ...(workbookProcessingId ? { workbookProcessingId } : {}) };
    const row = pickRecord(store, pack, 'job', config, localJobs, ownerId, options, () => false, reviewing);
    unresolved ||= !row.action;
    if (row.action !== 'use') {
      demand(!updatedJobs.has(row.targetId), `Для выгрузки «${config.name}» выберите отдельную копию.`);
      updatedJobs.add(row.targetId);
      const keepDirectory = row.action === 'update' ? store.job(row.targetId).value.exportDirectory : undefined;
      const target = directory ? path.resolve(directory) : keepDirectory;
      for (const key of required) {
        for (const { reference } of drafts.get(key)?.parameters ?? []) if (reference) required.add(reference.templateId);
      }
      const versions = [...required].filter(key => pendingVersions.has(key)).map(key => [key, pendingVersions.get(key)]);
      changes.jobs.push({ ...config, id: row.targetId, imported: true, schedule: null,
        ...(config.schedule ? { importedSchedule: config.schedule } : {}), ...(target ? { exportDirectory: target } : {}),
        ...(versions.length ? { importedVersions: Object.fromEntries(versions) } : {}),
        entries: entries.map(entry => ({ ...entry, values: stringify(entry.values) })) });
    }
    remember('job', source.id, ownerId, row.targetId);
    preview.jobs.push({ ...reviewRow(row), schedule: config.schedule });
  }
  return { changes, links, ownerId, preview, unresolved };
}

function applyImport(store, plan) {
  demand(!plan.unresolved, 'Выберите действия для совпадающих объектов.');
  for (const connection of plan.changes.connections) store.putConnection(connection);
  for (const { value, write, publish } of plan.changes.templates) {
    if (write) store.putDraft(value);
    if (publish) store.publish(value.id, value);
  }
  for (const { connectionId, path } of plan.changes.folders) if (path) store.putFolder('template', connectionId, path);
  for (const processing of plan.changes.processings) store.putProcessing(processing);
  for (const job of plan.changes.jobs) {
    demand(store.putJob(job, plan.ownerId, false).changes === 1, 'Выгрузка недоступна.');
  }
  for (const link of plan.links) store.linkImport(...link);
}

module.exports = { applyImport, importOverview, planImport };

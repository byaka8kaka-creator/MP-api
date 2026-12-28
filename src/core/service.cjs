const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { InputError, object, publicValue, readJson, stringify } = require('./json.cjs');
const { demand, folder, id, inputValues, profileFor, text, validateConnection, validateGraph, validateTemplate } = require('./model.cjs');
const { generalLog, logEvent, logTail, preview, referenceValues, runLog, sample } = require('./datasets.cjs');
const { processingDefaults, processingSteps, validateProcessing } = require('./processings.cjs');
const { scheduleDecision, schedulePeriodIssue, validateSchedule } = require('./schedule.cjs');
const { campaignRecipe, planCampaignReport } = require('./campaign-report.cjs');
const { validateWorkbook, validateWorkbookSources } = require('./workbook-processing.cjs');
const { processingDependencies, processingSheets, processingTemplates, workbookPlan } = require('./processing-plan.cjs');
const { exportConfig, jobValues, readConfig } = require('./config-package.cjs');
const { applyImport, importOverview, planImport } = require('./config-import.cjs');
const { deleteEmptyConnection, inspectConnectionTransfer, transferConnection } = require('./connection-transfer.cjs');
const { applyParameterUpdates, backupParameters, parameterIssues, planPublication, suggestParameters } = require('./parameter-sync.cjs');

function canConfigure(user) {
  return user.role === 'admin' || user.role === 'configurator';
}

function matchesPublication(review, revision) {
  if (revision !== undefined) return revision === (review.revision ?? null);
  return !review.processings.length && !review.jobs.some(job => job.moves.length || job.issues.length);
}

function folderScope(store, user, value) {
  demand(object(value) && ['job', 'template', 'processing'].includes(value.kind), 'Выберите раздел папки.');
  if (value.kind !== 'template') return '';
  const scope = id(value.scope);
  demand(canConfigure(user) && store.connection(scope), 'Доступ к подключению закрыт.');
  return scope;
}

function folderSettingsKey(user) {
  return `folderStates:${user.id}`;
}

function safeToSee(user, owner) {
  return user.role === 'admin' || user.id === owner;
}

const activeStates = new Set(['queued', 'running', 'waiting']);

function savedSources(run, bindings) {
  return bindings.some(index => {
    const progress = run.progress.sources?.[index];
    return progress?.rows > 0 || progress?.state === 'completed';
  });
}

function savedWorkbookSources(run, processing, lookup) {
  try {
    const { sourceIndices } = workbookPlan(processing, lookup, run.snapshot.sources);
    return savedSources(run, sourceIndices) ? sourceIndices : null;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return null;
  }
}

function formTemplate(template, version) {
  return {
    id: template.id, name: template.name, folder: template.folder, connectionId: template.connectionId, version,
    parameters: template.parameters.map(param => ({
      ...publicValue(param),
      defaultJson: param.default === undefined ? '' : stringify(param.default),
    })),
  };
}

function templateDependents(templates, templateId, includeDrafts = false) {
  const byReference = new Map();
  for (const template of templates) {
    for (const version of includeDrafts ? [template.published, template.draft] : [template.published]) {
      for (const { reference } of version?.parameters ?? []) {
        if (!reference) continue;
        const dependents = byReference.get(reference.templateId) ?? new Set();
        dependents.add(template.id);
        byReference.set(reference.templateId, dependents);
      }
    }
  }
  const affected = new Set([templateId]);
  for (const id of affected) {
    for (const dependent of byReference.get(id) ?? []) affected.add(dependent);
  }
  return affected;
}

class Service {
  constructor(store, vault) {
    this.store = store;
    this.vault = vault;
    this.migrateCampaignReports();
  }

  migrateCampaignReports() {
    const jobs = this.store.jobs().filter(job => job.value.campaignReport && !job.value.workbookProcessingId);
    if (!jobs.length) return;
    this.store.transaction(() => {
      for (const job of jobs) {
        const recipe = campaignRecipe(job.value.entries.map(entry => this.store.template(entry.templateId)?.published));
        if (!recipe) continue;
        let config;
        try { config = validateWorkbook({ ...recipe, id: randomUUID() }); }
        catch (error) {
          if (!(error instanceof InputError)) throw error;
          continue;
        }
        this.store.putProcessing(config);
        job.value.workbookProcessingId = config.id;
        delete job.value.campaignReport;
        this.store.putJob(job.value, job.owner, true);
      }
    });
  }

  workspace(user) {
    const store = this.store;
    const editor = canConfigure(user);
    const all = store.templates();
    const connections = store.connections();
    const visible = all.filter(record => record.published && (editor || record.published.available));
    const published = new Map(visible.map(record => [record.id, record.published]));
    const visibleIds = new Set(visible.map(record => record.id));
    const processings = new Map(store.processings().map(item => [item.id, item]));
    return {
      user,
      jobs: store.jobs(user.role === 'admin' ? null : user.id).map(item => {
        for (const entry of item.value.entries) {
          if (typeof entry.values !== 'string') entry.values = stringify(entry.values ?? {});
        }
        const issues = parameterIssues(item.value, published);
        const setup = item.value.imported ? this.jobIssues(store.user(item.owner), item.value) : issues;
        return { ...item, active: store.activeJob(item.id), setup, needsParameters: issues.length > 0 };
      }),
      runs: store.runs(user.role === 'admin' ? null : user.id),
      folders: store.folders().filter(row => row.kind === 'job' ? row.scope === user.id : editor),
      folderStates: store.setting(folderSettingsKey(user)) ?? {},
      options: visible.map(record => {
        const option = formTemplate(record.published, record.version);
        if (record.draft.connectionId === option.connectionId) option.folder = record.draft.folder;
        const connection = connections.find(item => item.id === option.connectionId);
        const endpoint = connection?.endpoints.find(item => item.id === record.published.endpointId);
        const { columns, expand, tables } = record.published.response;
        return { ...option, connection: connection?.name, sandbox: Boolean(endpoint?.sandbox), archived: Boolean(record.archived_at),
          processingDefaults: editor ? processingDefaults(record.published) : undefined,
          sheetDefaults: editor ? { columns, expand, tables } : undefined };
      }),
      draftOptions: editor ? all.filter(record => !record.published).map(record => {
        const definition = record.draft;
        const connection = connections.find(item => item.id === definition.connectionId);
        const endpoint = connection?.endpoints.find(item => item.id === definition.endpointId);
        const { columns, expand, tables } = definition.response;
        return { ...formTemplate(definition, 0), connection: connection?.name, draft: true, sandbox: Boolean(endpoint?.sandbox),
          archived: Boolean(record.archived_at), sheetDefaults: { columns, expand, tables } };
      }) : [],
      campaignPreset: editor ? stringify(campaignRecipe(visible.filter(item => !item.archived_at).map(item => item.published))) : undefined,
      processings: [...processings.values()].filter(item => editor ||
        processingTemplates(item, id => processings.get(id)).every(templateId => visibleIds.has(templateId))).map(item => {
        if (item.scope === 'workbook') {
          const sheets = processingSheets(item);
          return { ...publicValue({ ...item, sheets }), recipeJson: stringify({ sources: item.sources, steps: item.steps, sheets }, null, 2) };
        }
        const steps = processingSteps(item);
        return { ...item, steps: publicValue(steps), recipeJson: stringify({ steps, columns: item.columns }, null, 2) };
      }),
      connections: editor ? connections : [],
      templates: editor ? all.map(item => ({
        id: item.id, version: item.version, draft: publicValue(item.draft), draftJson: stringify(item.draft, null, 2),
        archived: Boolean(item.archived_at),
        published: item.published && publicValue(item.published), sampleRunId: item.sample_run_id,
        dictionary: store.dictionary(item.id) ?? null,
      })) : [],
      retention: user.role === 'admin' ? store.setting('retention') : null,
      users: user.role === 'admin' ? store.users() : [],
    };
  }

  saveFolder(user, value) {
    const scope = folderScope(this.store, user, value);
    if (value.kind === 'processing') demand(canConfigure(user), 'Папки обработок создаёт настройщик.');
    const name = folder(value.path);
    demand(name, 'Введите имя папки.');
    this.store.putFolder(value.kind, value.kind === 'job' ? user.id : scope, name);
  }

  saveFolderState(user, value) {
    const scope = folderScope(this.store, user, value);
    const path = folder(value.path);
    demand(path && typeof value.open === 'boolean', 'Укажите папку и её состояние.');
    const archived = value.kind === 'template' && value.archived === true;
    const key = folderSettingsKey(user);
    this.store.transaction(() => {
      const states = this.store.setting(key) ?? {};
      states[JSON.stringify([value.kind, scope, archived, path])] = value.open;
      this.store.saveSetting(key, states);
    });
  }

  saveProcessing(user, value) {
    demand(canConfigure(user), 'Обработки редактирует настройщик.');
    demand(object(value), 'Укажите настройки обработки.');
    const processingId = value.id ? id(value.id) : randomUUID();
    const previous = this.store.processing(processingId);
    const scope = value.scope ?? 'source';
    demand(['source', 'workbook'].includes(scope), 'Выберите область обработки.');
    demand(!previous || (previous.scope ?? 'source') === scope, 'Для другой области создайте отдельную обработку.');
    const processingFolder = folder(value.folder === undefined ? previous?.folder : value.folder);
    let processing;
    if (scope === 'workbook') {
      processing = validateWorkbook({ ...value, id: processingId });
      const previousIds = new Set(previous ? processingTemplates(previous) : []);
      for (const templateId of processingTemplates(processing)) {
        const record = this.store.template(templateId);
        demand((record?.published || previousIds.has(templateId) && record?.draft) && (!record.archived_at || previousIds.has(templateId)),
          'Выберите опубликованный шаблон для каждого источника.');
      }
      const { bindings } = workbookPlan(processing, id => this.store.processing(id));
      for (const source of processing.sources) {
        if (source.processingId) source.sheetId = bindings[source.alias].sheetId;
      }
    } else {
      const templateId = id(value.templateId);
      demand(!previous || previous.templateId === templateId, 'Создайте отдельную обработку для другого шаблона.');
      const record = this.store.template(templateId);
      demand(previous || !record?.archived_at, 'Восстановите шаблон для создания обработки.');
      processing = validateProcessing({ ...value, id: processingId, type: previous?.type }, record?.published ?? (previous && record?.draft));
    }
    this.store.putProcessing({ ...processing, folder: processingFolder });
    return processingId;
  }

  processingFor(user, processingId, template) {
    const config = this.store.processing(id(processingId));
    demand(config && config.scope !== 'workbook', 'Обработка источника отсутствует.');
    demand(canConfigure(user) || this.store.template(config.templateId)?.published?.available, 'Обработка недоступна.');
    return validateProcessing(config, template);
  }

  workbookFor(user, processingId, sources) {
    const config = this.store.processing(id(processingId));
    demand(config?.scope === 'workbook', 'Выберите обработку всей выгрузки.');
    const lookup = id => this.store.processing(id);
    demand(canConfigure(user) || processingTemplates(config, lookup).every(templateId => this.store.template(templateId)?.published?.available),
      'Обработка выгрузки недоступна.');
    return workbookPlan(validateWorkbook(config), lookup, sources);
  }

  processingUsage(user, processingId) {
    demand(canConfigure(user), 'Обработки редактирует настройщик.');
    const items = new Map(this.store.processings().map(item => [item.id, item]));
    demand(items.has(id(processingId)), 'Обработка отсутствует.');
    const dependents = [...items.values()].filter(item =>
      processingDependencies(item, id => items.get(id)).some(dependency => dependency.id === processingId));
    const affected = new Set([processingId, ...dependents.map(item => item.id)]);
    return {
      processings: dependents.map(item => ({ name: item.name, folder: item.folder,
        indirect: !item.sources.some(source => source.processingId === processingId) })),
      jobs: this.store.jobs().flatMap(({ value }) => {
        const selected = [value.workbookProcessingId, ...value.entries.map(entry => entry.processingId)];
        return selected.some(id => affected.has(id)) ? [{ name: value.name, folder: value.folder,
          indirect: !selected.includes(processingId) }] : [];
      }),
    };
  }

  deleteProcessing(user, processingId) {
    this.store.transaction(() => {
      const { processings, jobs } = this.processingUsage(user, processingId);
      const usedBy = [...processings, ...jobs];
      demand(!usedBy.length, `Уберите обработку из источников и выгрузок перед удалением. ${usedBy.map(item => item.name).join(', ')}`);
      this.store.removeProcessing(processingId);
    });
  }

  processingFromRun(user, run, value) {
    if (value.workbook === true) {
      const workbook = this.workbookFor(user, value.processingId, run.snapshot.sources);
      demand(savedSources(run, workbook.sourceIndices), 'В запуске нет сохранённых строк для обработки.');
      return { processing: workbook.processing, workbook };
    }
    const index = value.source;
    demand(Number.isInteger(index) && run.snapshot.sources[index], 'Выберите источник данных.');
    const progress = run.progress.sources?.[index];
    demand(progress?.rows > 0 || progress?.state === 'completed', 'В этом источнике нет сохранённых строк.');
    return { sourceIndex: index, processing: this.processingFor(user, value.processingId, run.snapshot.sources[index].template) };
  }

  processingRuns(user, templateId, workbookSources, processingId) {
    demand(canConfigure(user), 'Настройка обработки доступна настройщику.');
    const items = new Map(this.store.processings().map(item => [item.id, item]));
    const lookup = id => items.get(id);
    let workbook;
    if (workbookSources !== undefined) {
      const idForPreview = processingId ? id(processingId) : randomUUID();
      try { workbook = { id: idForPreview, name: lookup(idForPreview)?.name ?? 'Предпросмотр', sources: validateWorkbookSources(workbookSources) }; }
      catch (error) {
        if (!(error instanceof InputError)) throw error;
        return [];
      }
      workbookPlan(workbook, lookup);
    } else id(templateId);
    return this.store.runs(user.role === 'admin' ? null : user.id).flatMap(summary => {
      if (activeStates.has(summary.state)) return [];
      const run = this.store.run(summary.id);
      if (!run) return [];
      if (workbook) {
        const bindings = savedWorkbookSources(run, workbook, lookup);
        return bindings ? [{ runId: run.id, name: summary.name, created: summary.created,
          rows: bindings.reduce((sum, index) => sum + (run.progress.sources?.[index]?.rows ?? 0), 0) }] : [];
      }
      return run.snapshot.sources.flatMap((source, index) => {
        const progress = run.progress.sources?.[index];
        return source.template.id === templateId && (progress?.rows > 0 || progress?.state === 'completed')
          ? [{ runId: run.id, source: index, name: summary.name, created: summary.created, rows: progress.rows }]
          : [];
      });
    });
  }

  processingPreview(user, value) {
    demand(canConfigure(user), 'Настройка обработки доступна настройщику.');
    const run = this.getRun(user, value.runId);
    demand(!activeStates.has(run.state), 'Дождитесь завершения запуска.');
    if (value.scope === 'workbook') {
      const processing = validateWorkbook({ ...value, id: value.id ?? randomUUID() });
      const workbook = workbookPlan(processing, id => this.store.processing(id), run.snapshot.sources);
      demand(savedSources(run, workbook.sourceIndices), 'В запуске нет сохранённых строк для предпросмотра.');
      return { runId: run.id, processing, workbook };
    }
    const index = value.source;
    demand(Number.isInteger(index) && run.snapshot.sources[index], 'Выберите сохранённый источник.');
    const progress = run.progress.sources?.[index];
    demand(progress?.rows > 0 || progress?.state === 'completed', 'У источника нет готовых данных.');
    const processing = validateProcessing({ ...value, id: value.id ?? randomUUID() }, run.snapshot.sources[index].template);
    return { runId: run.id, sourceIndex: index, processing };
  }

  saveConnection(user, raw) {
    demand(canConfigure(user), 'Подключения редактирует настройщик.');
    const value = readJson(raw, 'Подключение');
    demand(object(value), 'Подключение должно быть объектом.');
    const config = validateConnection({ ...value, id: value.id || randomUUID() });
    const before = this.store.connection(config.id);
    this.store.transaction(() => {
      for (const previous of before?.endpoints ?? []) {
        const next = config.endpoints.find(endpoint => endpoint.id === previous.id);
        for (const environment of ['production', 'sandbox']) {
          const field = environment === 'sandbox' ? 'sandbox' : 'url';
          const origin = endpoint => endpoint?.[field] ? new URL(endpoint[field]).origin : null;
          for (const profile of before.profiles) {
            const same = config.profiles.find(item => item.id === profile.id);
            if (origin(previous) !== origin(next) || !same || stringify(same.headers) !== stringify(profile.headers)) {
              this.store.clearSecret(config.id, previous.id, profile.id, environment);
            }
          }
        }
      }
      this.store.putConnection(config);
    });
    return config.id;
  }

  credentialSettings(user, value, save = false) {
    demand(canConfigure(user), 'Подключения редактирует настройщик.');
    const { connectionId, endpointId, profileId, environment } = value;
    const connection = this.store.connection(id(connectionId));
    const endpoint = connection?.endpoints.find(item => item.id === endpointId);
    const profile = connection?.profiles.find(item => item.id === profileId);
    demand(endpoint && profile && ['production', 'sandbox'].includes(environment) &&
      (environment !== 'sandbox' || endpoint.sandbox), 'Выберите адрес, среду и профиль авторизации.');
    if (save) {
      if (value.clear === true) {
        this.store.clearSecret(connectionId, endpointId, profileId, environment);
      } else {
        const auth = Object.fromEntries(profile.headers.map(header => {
          const raw = value.values?.[header.key];
          demand(typeof raw === 'string' && raw.trim() && raw.length <= 16_384 && !/[\r\n]/.test(raw), `Заполните заголовок «${header.name}».`);
          return [header.key, raw.trim()];
        }));
        const expires = value.expires ? Date.parse(`${value.expires}T23:59:59.999Z`) : null;
        demand(expires === null || Number.isFinite(expires), 'Некорректная дата окончания действия.');
        this.store.putSecret(connectionId, endpointId, profileId, environment, this.vault.encrypt(JSON.stringify(auth)), expires);
      }
    }
    const stored = this.store.secretRef(connectionId, endpointId, profileId, environment);
    return { configured: Boolean(stored), expires: stored?.expires ?? null };
  }

  connectionTransfer(user, value) {
    demand(canConfigure(user), 'Перенос шаблонов доступен настройщику.');
    return value.targetId ? transferConnection(this.store, value.connectionId, value.targetId)
      : inspectConnectionTransfer(this.store, value.connectionId);
  }

  deleteConnection(user, connectionId) {
    demand(canConfigure(user), 'Удаление подключения доступно настройщику.');
    deleteEmptyConnection(this.store, connectionId);
  }

  saveDraft(user, raw) {
    demand(canConfigure(user), 'Шаблоны редактирует настройщик.');
    const value = readJson(raw, 'Черновик');
    demand(object(value), 'Черновик должен быть объектом.');
    if (value.id) demand(!this.store.template(id(value.id))?.archived_at, 'Восстановите шаблон для редактирования.');
    const connection = this.store.connection(id(value.connectionId));
    const template = validateTemplate({ ...value, id: value.id || randomUUID() }, connection);
    const graph = new Map(this.store.templates().map(item => [item.id, item.published ?? item.draft]));
    graph.set(template.id, template);
    validateGraph(template, graph);
    this.store.putDraft(template);
    return template.id;
  }

  publication(user, templateId) {
    demand(canConfigure(user), 'Версии публикует настройщик.');
    const record = this.store.template(id(templateId));
    demand(record, 'Черновик отсутствует.');
    demand(!record.archived_at, 'Восстановите шаблон для публикации.');
    const draft = validateTemplate(record.draft, this.store.connection(record.draft.connectionId));
    return planPublication(this.store, [draft]);
  }

  previewPublish(user, templateId) {
    return this.publication(user, templateId).review;
  }

  publish(user, templateId, revision) {
    return this.store.transaction(() => {
      const { review, updates } = this.publication(user, templateId);
      demand(matchesPublication(review, revision),
        'Шаблон или связанные настройки изменились. Повторите проверку публикации.');
      const version = this.store.publish(templateId);
      applyParameterUpdates(this.store, updates);
      return version;
    });
  }

  syncParameters(user, { templateId, version, values }) {
    const record = this.store.template(id(templateId));
    demand(record?.published && (canConfigure(user) || record.published.available), 'Шаблон недоступен.');
    demand(record.version === version, 'Версия шаблона изменилась. Откройте выгрузку заново.');
    return suggestParameters(record.published, this.store.versions(templateId), values);
  }

  templateUsage(user, templateId) {
    demand(canConfigure(user), 'Управление шаблонами доступно настройщику.');
    demand(this.store.template(id(templateId)), 'Шаблон отсутствует.');
    const records = this.store.templates();
    const published = templateDependents(records, templateId);
    const affected = templateDependents(records, templateId, true);
    const processings = new Map(this.store.processings().map(item => [item.id, item]));
    return {
      jobs: this.store.jobs().filter(job => job.value.entries.some(entry => published.has(entry.templateId)))
        .map(job => ({ name: job.value.name, folder: job.value.folder,
          indirect: !job.value.entries.some(entry => entry.templateId === templateId) })),
      processings: [...processings.values()].filter(processing =>
        processingTemplates(processing, id => processings.get(id)).some(id => published.has(id)))
        .map(processing => ({ name: processing.name, indirect: !processingTemplates(processing).includes(templateId) })),
      templates: records.filter(record => record.id !== templateId && affected.has(record.id))
        .map(record => ({ name: record.draft.name, folder: record.draft.folder,
          connection: this.store.connection(record.draft.connectionId)?.name,
          draftOnly: !published.has(record.id) })),
      runs: this.store.activeRuns().map(active => this.store.run(active.id))
        .filter(run => run?.snapshot.sources.some(source => source.template.id === templateId))
        .map(run => ({ name: run.name })),
    };
  }

  archiveTemplate(user, templateId, archived) {
    demand(canConfigure(user), 'Управление шаблонами доступно настройщику.');
    demand(this.store.template(id(templateId)) && typeof archived === 'boolean', 'Выберите шаблон и действие.');
    this.store.archiveTemplate(templateId, archived);
  }

  deleteTemplate(user, templateId) {
    this.store.transaction(() => {
      const usage = this.templateUsage(user, templateId);
      demand(Object.values(usage).every(list => list.length === 0), 'Шаблон используется. Откройте «Где используется» или отправьте его в архив.');
      this.store.removeTemplate(templateId);
    });
  }

  pack(user, selection) {
    demand(canConfigure(user), 'Пакеты настроек экспортирует настройщик.');
    return stringify(exportConfig(this.store, user, selection), null, 2);
  }

  inspectImport(user, raw) {
    demand(canConfigure(user), 'Пакеты настроек импортирует настройщик.');
    return importOverview(this.store, readConfig(raw));
  }

  previewImport(user, raw, options) {
    demand(canConfigure(user), 'Пакеты настроек импортирует настройщик.');
    const { changes, preview } = planImport(this.store, user, readConfig(raw), options, true);
    const { review } = this.importPublication(changes);
    if (review.templates.length) preview.publication = review;
    return preview;
  }

  importPublication(changes) {
    const definitions = changes.templates.filter(item => item.publish).map(item => item.value);
    return planPublication(this.store, definitions, changes);
  }

  import(user, raw, options) {
    demand(canConfigure(user), 'Пакеты настроек импортирует настройщик.');
    const pack = readConfig(raw);
    const plan = this.store.transaction(() => {
      const prepared = planImport(this.store, user, pack, options);
      const { review, updates } = this.importPublication(prepared.changes);
      demand(matchesPublication(review, options?.publicationRevision),
        'Связанные настройки изменились. Повторите проверку импорта.');
      applyImport(this.store, prepared);
      applyParameterUpdates(this.store, updates);
      return prepared;
    });
    return { connections: pack.connections.size, templates: pack.templates.size, processings: pack.processings.size, jobs: pack.jobs.size,
      connectionIds: plan.links.filter(link => link[0] === 'connection').map(link => link[4]),
      created: Object.fromEntries(['connections', 'templates', 'processings', 'jobs'].map(kind => [kind,
        plan.preview[kind].filter(item => item.action === 'copy').length])),
      jobResults: plan.links.filter(link => link[0] === 'job').map(link => {
        const record = this.store.job(link[4]);
        return { name: record.value.name, issues: this.jobIssues(this.store.user(record.owner), record.value) };
      }) };
  }

  source(user, entry, draft = false, runDay = new Date()) {
    const record = this.store.template(id(entry.templateId));
    demand(record && (draft ? canConfigure(user) : record.published && (canConfigure(user) || record.published.available)),
      'Шаблон недоступен.');
    const definition = draft ? record.draft : record.published;
    const connection = this.store.connection(definition.connectionId);
    const template = validateTemplate(definition, connection);
    const environment = entry.environment ?? 'production';
    demand(['production', 'sandbox'].includes(environment), 'Выберите рабочую или тестовую среду.');
    const source = { template, connection, environment, version: draft ? null : record.version, references: {} };
    if (entry.processingId) source.processing = this.processingFor(user, entry.processingId, template);
    const { endpoint, profile } = profileFor(source);
    demand(environment !== 'sandbox' || endpoint.sandbox, 'В подключении отсутствует адрес песочницы.');
    const inputs = typeof entry.values === 'string' ? readJson(entry.values, 'Параметры запуска') : entry.values ?? {};
    source.values = inputValues(template, inputs, true, runDay);
    for (const param of template.parameters) {
      if (!param.reference || param.reference.refresh === 'run' ||
        (param.reference.mode !== 'all' && source.values[param.name] == null)) continue;
      const reference = this.store.dictionary(param.reference.templateId);
      demand(reference, `Сначала обновите справочник для параметра «${param.label}».`);
      source.references[param.name] = reference.run_id;
    }
    const secret = profile && this.store.secretRef(connection.id, endpoint.id, profile.id, environment);
    source.secretId = secret?.id ?? null;
    source.secretExpires = secret?.expires ?? null;
    return source;
  }

  planSources(user, entries, draft, runDay) {
    const sources = entries.map(entry => this.source(user, entry, draft, runDay));
    const outputCount = sources.length;
    const dependencies = new Map();
    const visiting = new Set();
    const order = [];
    const addToOrder = index => {
      const source = sources[index];
      visiting.add(source.template.id);
      for (const param of source.template.parameters) {
        const ref = param.reference;
        if (ref?.refresh !== 'run') continue;
        demand(!visiting.has(ref.templateId), 'Настройки создают цикл зависимых запросов.');
        const key = JSON.stringify([ref.templateId, source.environment]);
        let dependencyIndex = dependencies.get(key);
        if (dependencyIndex === undefined) {
          const entry = { templateId: ref.templateId, environment: source.environment };
          const dependency = this.source(user, entry, false, runDay);
          dependencyIndex = sources.length;
          dependencies.set(key, dependencyIndex);
          sources.push({ ...dependency, isDependency: true });
          addToOrder(dependencyIndex);
        }
        demand(sources[dependencyIndex].connection.id === source.connection.id, 'Зависимый запрос должен быть из того же подключения.');
        source.liveReferences ??= {};
        source.liveReferences[param.name] = dependencyIndex;
      }
      visiting.delete(source.template.id);
      order.push(index);
    };
    for (let index = 0; index < outputCount; index++) addToOrder(index);
    return sources.length === outputCount ? { sources } : { sources, order };
  }

  jobIssues(owner, job) {
    const issues = new Set();
    const records = new Map();
    const workbook = job.workbookProcessingId && this.store.processing(job.workbookProcessingId);
    const required = new Set(job.entries.map(entry => entry.templateId));
    if (workbook) for (const key of processingTemplates(workbook, key => this.store.processing(key))) required.add(key);
    for (const key of required) {
      const record = this.store.template(key);
      records.set(key, record);
      const configured = record?.published ?? record?.draft;
      if (!record?.published || record.version < (job.importedVersions?.[key] ?? 0)) {
        issues.add(configured ? `Опубликуйте шаблон «${configured.name}».` : 'Выберите доступный шаблон запроса.');
      }
      for (const { reference } of configured?.parameters ?? []) if (reference) required.add(reference.templateId);
    }
    for (const entry of job.entries) {
      const record = records.get(entry.templateId);
      if (!record?.published) continue;
      try {
        const { sources } = this.planSources(owner, [entry], false, new Date());
        for (const source of sources) {
          const { profile } = profileFor(source);
          if (profile?.headers.length && (!source.secretId || source.secretExpires && source.secretExpires <= Date.now())) {
            issues.add(`Настройте авторизацию «${source.connection.name}» для шаблона «${source.template.name}».`);
          }
        }
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        issues.add(`${record.published.name}. ${error.message}`);
      }
    }
    if (job.workbookProcessingId && !issues.size) {
      try {
        this.workbookFor(owner, job.workbookProcessingId, job.entries.map(entry => ({ template: records.get(entry.templateId).published })));
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        issues.add(error.message);
      }
    }
    return [...issues];
  }

  saveJob(user, value) {
    const jobId = value.id ? id(value.id) : randomUUID();
    const existing = this.store.job(jobId);
    demand(!existing || (existing.deleted_at === null && safeToSee(user, existing.owner)), 'Выгрузка недоступна.');
    const owner = existing ? this.store.user(existing.owner) : user;
    const imported = existing?.value.imported === true;
    demand(Array.isArray(value.entries) && value.entries.length > 0 && value.entries.length <= 30, 'Выберите от 1 до 30 источников.');
    const previousEntries = new Map();
    for (const entry of existing?.value.entries ?? []) {
      previousEntries.set(entry.templateId, (previousEntries.get(entry.templateId) ?? 0) + 1);
    }
    const entries = value.entries.map(item => {
      const entry = { templateId: id(item.templateId), environment: item.environment ?? 'production', values: item.values ?? '{}' };
      const record = this.store.template(entry.templateId);
      demand(item.templateVersion === undefined || item.templateVersion === record?.version,
        'Версия шаблона изменилась. Откройте выгрузку заново.');
      if (record?.archived_at) {
        const count = previousEntries.get(entry.templateId) ?? 0;
        demand(count > 0, 'Восстановите шаблон для добавления нового источника.');
        previousEntries.set(entry.templateId, count - 1);
      }
      if (imported) {
        demand(record && ['production', 'sandbox'].includes(entry.environment), 'Выберите шаблон и среду API.');
        entry.values = stringify(jobValues(entry.values));
      }
      if (item.processingId) entry.processingId = id(item.processingId);
      return entry;
    });
    const { sources } = !imported || value.campaignReport === true ? this.planSources(owner, entries, false, new Date()) : {};
    demand(['xlsx', 'csv'].includes(value.format), 'Выберите XLSX или CSV.');
    const schedule = validateSchedule(value.schedule);
    if (schedule) {
      const issue = schedulePeriodIssue(schedule, entries.map(entry => this.store.template(entry.templateId)?.published));
      demand(!issue, issue);
    }
    const exportDirectory = value.exportDirectory ?? existing?.value.exportDirectory ?? '';
    demand(typeof exportDirectory === 'string' &&
      (!exportDirectory || path.isAbsolute(exportDirectory) && !exportDirectory.includes('\0')), 'Укажите полный путь к папке сохранения.');
    const job = { id: jobId, name: text(value.name, 'название выгрузки'), folder: folder(value.folder),
      entries, format: value.format, schedule,
      ...(exportDirectory ? { exportDirectory: path.resolve(exportDirectory) } : {}),
      ...(imported ? { imported: true, importedVersions: existing.value.importedVersions,
        ...(!schedule && existing.value.importedSchedule ? { importedSchedule: existing.value.importedSchedule } : {}) } : {}) };
    if (existing?.value.previousParameters) job.previousParameters = existing.value.previousParameters;
    if (existing && stringify(entries) !== stringify(existing.value.entries)) {
      const published = new Map(this.store.templates().map(record => [record.id, record.published]));
      if (parameterIssues(existing.value, published).length) job.previousParameters = backupParameters(existing.value);
    }
    let createdProcessing;
    if (value.workbookProcessingId) {
      const key = id(value.workbookProcessingId);
      if (imported) demand(this.store.processing(key)?.scope === 'workbook', 'Выберите обработку всей выгрузки.');
      else this.workbookFor(owner, key, sources);
      job.workbookProcessingId = key;
    } else if (value.campaignReport === true) {
      planCampaignReport(sources);
      const recipe = campaignRecipe(sources.filter(source => !source.isDependency).map(source => source.template));
      demand(recipe, 'Выберите подходящие шаблоны для «Свода РК».');
      createdProcessing = validateWorkbook({ ...recipe, id: randomUUID() });
      job.workbookProcessingId = createdProcessing.id;
    }
    if (imported && schedule && !createdProcessing) {
      const [issue] = this.jobIssues(owner, job);
      demand(!issue, issue);
    }
    const unchanged = JSON.stringify(existing?.value.schedule ?? null) === JSON.stringify(schedule);
    this.store.transaction(() => {
      if (createdProcessing) this.store.putProcessing(createdProcessing);
      demand(this.store.putJob(job, owner.id, unchanged).changes === 1, 'Выгрузка недоступна.');
    });
    return jobId;
  }

  deleteJob(user, jobId) {
    const job = this.store.job(id(jobId));
    demand(job && safeToSee(user, job.owner), 'Выгрузка недоступна.');
    this.store.deleteJob(job.id);
  }

  createRun(user, value, now = Date.now(), lookbackDays) {
    const runDay = new Date(now);
    if (value.kind === 'job') {
      const job = this.store.job(id(value.jobId));
      demand(job && job.deleted_at === null && safeToSee(user, job.owner), 'Выгрузка недоступна.');
      const actor = this.store.user(job.owner);
      if (job.value.imported) {
        const [issue] = this.jobIssues(actor, job.value);
        demand(!issue, issue);
      }
      let entries = job.value.entries;
      if (lookbackDays) {
        const templates = entries.map(entry => this.store.template(entry.templateId)?.published);
        const issue = schedulePeriodIssue({ lookbackDays }, templates);
        demand(!issue, issue);
        entries = entries.map((entry, index) => {
          const period = templates[index]?.period;
          if (!period) return entry;
          return { ...entry, values: { ...jobValues(entry.values),
            [period.from]: { daysFromRun: -lookbackDays }, [period.to]: { daysFromRun: -1 } } };
        });
      }
      const snapshot = { format: job.value.format, ...this.planSources(actor, entries, false, runDay),
        ...(lookbackDays ? { lookbackDays } : {}),
        exportDirectory: job.value.exportDirectory,
        scheduledFor: value.scheduledFor ?? null };
      if (job.value.workbookProcessingId) {
        snapshot.workbook = this.workbookFor(actor, job.value.workbookProcessingId, snapshot.sources);
      } else if (job.value.campaignReport) snapshot.campaignReport = planCampaignReport(snapshot.sources);
      return this.store.createRun({ owner: job.owner, jobId: job.id, name: job.value.name, kind: 'job', snapshot, now });
    }
    demand(canConfigure(user) && ['test', 'dictionary'].includes(value.kind), 'Запуск доступен настройщику.');
    const snapshot = this.planSources(user, [value.entry], value.kind === 'test', runDay);
    return this.store.createRun({ owner: user.id, name: snapshot.sources[0].template.name, kind: value.kind, snapshot, now });
  }

  credentials(runId) {
    const run = this.store.run(runId);
    return run.snapshot.sources.map(source => {
      if (!source.secretId) return {};
      const secret = this.store.secret(source.secretId);
      if (!secret) return {};
      try { return JSON.parse(this.vault.decrypt(secret.encrypted)); } catch { return {}; }
    });
  }

  getRun(user, runId) {
    const run = this.store.run(id(runId));
    demand(run && safeToSee(user, run.owner), 'Запуск недоступен.');
    return run;
  }

  runSummary(user, runId) {
    const run = this.getRun(user, runId);
    const { snapshot, ...summary } = run;
    const processings = activeStates.has(run.state) ? [] : this.store.processings();
    const byId = new Map(processings.map(item => [item.id, item]));
    const lookup = id => byId.get(id);
    const workbookChoices = processings.filter(item => item.scope === 'workbook' &&
      (canConfigure(user) || processingTemplates(item, lookup).every(templateId => this.store.template(templateId)?.published?.available)) &&
      savedWorkbookSources(run, item, lookup)).map(item => item.id);
    return {
      ...summary, scheduledFor: snapshot.scheduledFor, lookbackDays: snapshot.lookbackDays, workbookChoices,
      workbookProcessingName: snapshot.workbook?.processing.name ?? (snapshot.campaignReport ? 'Свод РК' : undefined),
      sources: snapshot.sources.map(source => {
        const values = { ...(source.resolved ?? source.values) };
        for (const name of Object.keys(source.liveReferences ?? {})) {
          const list = values[name];
          if (Array.isArray(list) && list.length > 100) values[name] = { total: list.length, firstItems: list.slice(0, 100) };
        }
        return {
          name: source.template.name, version: source.version, environment: source.environment,
          templateId: source.template.id, processingName: source.processing?.name,
          isDependency: Boolean(source.isDependency), values: stringify(values, null, 2),
        };
      }),
    };
  }

  async result(user, value) {
    const run = this.getRun(user, value.runId);
    demand(Number.isInteger(value.source) && run.snapshot.sources[value.source], 'Источник отсутствует.');
    demand(Number.isSafeInteger(value.offset) && value.offset >= 0, 'Некорректная страница просмотра.');
    return preview(this.store, run, value.source, value.offset);
  }

  async testSample(user, templateId) {
    demand(canConfigure(user), 'Образец доступен настройщику.');
    const record = this.store.template(id(templateId));
    return record?.sample_run_id ? sample(this.store, record.sample_run_id, 0) : null;
  }

  async dictionaryOptions(user, value) {
    const record = this.store.template(id(value.templateId));
    const definition = value.draft && canConfigure(user) ? record?.draft : record?.published;
    demand(definition && (canConfigure(user) || definition.available), 'Этот шаблон недоступен.');
    const reference = definition.parameters.find(parameter => parameter.name === value.parameter)?.reference;
    demand(reference && reference.refresh !== 'run', 'Параметр не связан с ручным справочником.');
    const dictionary = this.store.dictionary(reference.templateId);
    if (!dictionary) return { updated: null, values: [], more: false };
    const run = this.store.run(dictionary.run_id);
    const offset = value.offset ?? 0;
    demand(Number.isSafeInteger(offset) && offset >= 0, 'Некорректная страница справочника.');
    const values = [];
    let index = 0;
    for await (const item of referenceValues(this.store, run, reference)) {
      if (index++ < offset) continue;
      values.push(stringify(item));
      if (values.length > 100) break;
    }
    return { updated: dictionary.updated, values: values.slice(0, 100), more: values.length > 100,
      rows: run.progress.sources[0].rows };
  }

  logPath(user, value) {
    if (value.runId) return runLog(this.store, this.getRun(user, value.runId).id);
    demand(canConfigure(user), 'Общий журнал доступен настройщику.');
    if (!value.day) return generalLog(this.store);
    demand(/^\d{4}-\d{2}-\d{2}$/.test(value.day), 'Укажите дату журнала.');
    return path.join(this.store.root, 'logs', `${value.day}.ndjson`);
  }

  async logs(user, value) {
    return logTail(this.logPath(user, value));
  }

  async startScheduled(now, dispatch) {
    for (const job of this.store.jobs()) {
      const decision = scheduleDecision(job, this.store.activeJob(job.id), now);
      if (!decision) continue;
      const { cursor, pendingAt, pendingSlot, start, scheduledFor } = decision;
      let runId;
      let failure;
      this.store.transaction(() => {
        const current = this.store.job(job.id);
        if (current?.deleted_at !== null || stringify(current.value.schedule) !== stringify(job.value.schedule)) return;
        this.store.scheduleJob(job.id, cursor, pendingAt, pendingSlot, decision.states);
        if (!start) return;
        const user = this.store.user(job.owner);
        try {
          runId = this.createRun(user, { kind: 'job', jobId: job.id, scheduledFor }, now, decision.lookbackDays);
        } catch (error) {
          failure = error instanceof InputError ? error.message : 'Не удалось запланировать выгрузку.';
          const id = this.store.createRun({ owner: job.owner, jobId: job.id, name: job.value.name, kind: 'job',
            snapshot: { sources: [], scheduledFor, lookbackDays: decision.lookbackDays } });
          this.store.updateRun(id, 'failed', { error: failure });
          runId = id;
        }
      });
      if (failure) await logEvent(this.store, runId, 'schedule_failed', { problem: failure }, true);
      if (runId && !failure) dispatch(runId);
    }
  }

  async restoreFinishedTimes() {
    const terminalEvents = { cancelled: 'cancelled', interrupted: 'interrupted', failed: 'schedule_failed' };
    for (const run of this.store.runsWithoutFinish()) {
      const log = await logTail(runLog(this.store, run.id)).catch(() => '');
      const fallback = terminalEvents[run.state];
      for (const line of log.trimEnd().split('\n').reverse()) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (!(event?.type === 'finished' && event.state === run.state) && !(fallback && event?.type === fallback)) continue;
        const time = Date.parse(event.at);
        if (!Number.isFinite(time) || time < run.created) continue;
        this.store.restoreRunFinish(run.id, run.state, time);
        break;
      }
    }
  }

  async recover(dispatch) {
    for (const { id: runId, state } of this.store.activeRuns()) {
      if (state === 'queued') { dispatch(runId); continue; }
      const run = this.store.run(runId);
      run.progress.sources ??= {};
      for (const [index, source] of run.snapshot.sources.entries()) {
        const progress = run.progress.sources[index] ??= { name: source.template.name, rows: 0, state: 'interrupted' };
        progress.rows = this.store.pages(runId, index).reduce((total, page) => total + page.rows, 0);
        if (progress.state === 'running') progress.state = 'interrupted';
      }
      delete run.progress.waiting;
      delete run.progress.exporting;
      this.store.updateRun(runId, 'interrupted', run.progress);
      await logEvent(this.store, runId, 'interrupted', {}, true);
      const allComplete = run.snapshot.sources.length && Object.values(run.progress.sources).every(source => source.state === 'completed');
      const resumable = (run.kind === 'job' && allComplete) || run.snapshot.sources.some((source, index) =>
        source.template.recovery !== 'decision' && run.progress.sources[index].state !== 'completed');
      if (!resumable || run.kind === 'test') continue;
      for (const [index, source] of run.snapshot.sources.entries()) {
        if (run.progress.sources?.[index]?.state === 'completed') continue;
        if (source.template.recovery === 'decision') {
          source.skipOnRecovery = true;
        } else if (source.template.recovery === 'restart') {
          this.store.db.prepare('DELETE FROM pages WHERE run_id = ? AND source = ?').run(runId, index);
          await fs.rm(path.join(this.store.root, 'data', 'runs', runId, `source-${index + 1}`), { recursive: true, force: true });
        }
      }
      this.store.readyRun(runId, run.snapshot);
      this.store.updateRun(runId, 'queued', run.progress);
      dispatch(runId);
    }
  }
}

module.exports = { Service, canConfigure, safeToSee, validateGraph };

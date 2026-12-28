const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { InputError, pathParts, stringify } = require('./json.cjs');
const { inputValues, unknownParameters, validateGraph } = require('./model.cjs');
const { schedulePeriodIssue } = require('./schedule.cjs');
const { jobValues } = require('./config-package.cjs');
const { processingTemplates } = require('./processing-plan.cjs');

function sameField(left, right) {
  return left.where === right.where && left.key === right.key && left.type === right.type;
}

function compareParameters(previous, next) {
  const before = previous.parameters;
  const after = next.parameters;
  const renames = new Map();
  const changes = [];
  for (const old of before) {
    const current = after.find(param => param.name === old.name);
    if (current) {
      if (!isDeepStrictEqual(old, current)) {
        changes.push(old.type === current.type ? `Изменён параметр «${old.name}»` : `${old.name} · ${old.type} → ${current.type}`);
      }
      continue;
    }
    const matches = after.filter(param => sameField(param, old));
    const [target] = matches;
    // Both sides must be unique. Two fields sharing a key cannot identify a rename.
    if (matches.length === 1 && !before.some(param => param.name === target.name) &&
      before.filter(param => sameField(param, old)).length === 1 && target.reference?.mode !== 'all') {
      renames.set(old.name, target.name);
      changes.push(`${old.name} → ${target.name}`);
    } else {
      changes.push(`Удалён параметр «${old.name}»`);
    }
  }
  const renamed = new Set(renames.values());
  for (const param of after) {
    if (renamed.has(param.name) || before.some(old => old.name === param.name)) continue;
    changes.push(`Добавлен ${param.required ? 'обязательный' : 'необязательный'} параметр «${param.name}»`);
  }
  if (!isDeepStrictEqual(previous.period, next.period)) changes.push('Изменились настройки периода запроса');
  return { renames, changes };
}

function moveValues(original, renames) {
  const values = { ...original };
  const moves = [];
  for (const [from, to] of renames) {
    if (!Object.hasOwn(values, from) || Object.hasOwn(values, to)) continue;
    values[to] = values[from];
    delete values[from];
    moves.push(`${from} → ${to}`);
  }
  return { values, moves };
}

// Old jobs may predate automatic synchronization by several template versions.
function suggestParameters(template, versions, raw) {
  const original = jobValues(raw);
  const unknown = unknownParameters(template, original);
  const renames = new Map();
  const candidates = new Map(unknown.map(key => [key, new Set()]));
  for (const { value } of versions) {
    const old = value.parameters.filter(param => candidates.has(param.name));
    if (!old.length) continue;
    const diff = compareParameters(value, template);
    for (const param of old) {
      candidates.get(param.name).add(diff.renames.get(param.name));
    }
  }
  for (const [key, options] of candidates) {
    const [target] = options;
    if (target && options.size === 1) renames.set(key, target);
  }
  const targets = [...renames.values()];
  for (const [from, to] of renames) {
    if (targets.indexOf(to) !== targets.lastIndexOf(to)) renames.delete(from);
  }
  const { values, moves } = moveValues(original, renames);
  const remaining = unknownParameters(template, values);
  return { json: stringify(values, null, 2), moves, unknown: remaining,
    issue: remaining.length ? '' : parameterIssue(template, values, new Date()) };
}

function liveDependencies(template) {
  return template.parameters.flatMap(({ reference }) => reference?.refresh === 'run' ? [reference.templateId] : []);
}

function parameterIssue(template, raw, day) {
  try {
    inputValues(template, jobValues(raw), true, day);
    return '';
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return error.message;
  }
}

function parameterIssues(job, published, day = new Date()) {
  const issues = [];
  const dependencies = new Set();
  function check(templateId, raw, label) {
    const template = published.get(templateId);
    if (!template) return;
    for (const key of liveDependencies(template)) dependencies.add(key);
    const issue = parameterIssue(template, raw, day);
    if (issue) issues.push(`${label}. ${issue}`);
  }
  const scheduleIssue = schedulePeriodIssue(job.schedule, job.entries.map(entry => published.get(entry.templateId)));
  if (scheduleIssue) issues.push(scheduleIssue);
  job.entries.forEach((entry, index) => check(entry.templateId, entry.values, `Источник ${index + 1}`));
  for (const key of dependencies) check(key, {}, `Зависимый запрос «${published.get(key)?.name}»`);
  return issues;
}

function backupParameters(job) {
  return { savedAt: Date.now(), entries: job.entries.map(({ templateId, values }) => ({
    templateId, values: typeof values === 'string' ? values : stringify(values ?? {}),
  })) };
}

function reviewProcessing(processing, changes, lookup) {
  const notes = [];
  const paths = [];
  for (const id of processingTemplates(processing, lookup)) {
    const change = changes.get(id);
    if (change?.responseChanged) notes.push(`Проверьте поля ответа «${change.name}» на сохранённом запуске.`);
  }
  for (const source of processing.sources ?? []) {
    const change = changes.get(source.templateId);
    if (!change) continue;
    for (const field of source.requestFields ?? []) {
      const [name, ...tail] = pathParts(field.path);
      const target = change.renames.get(name);
      if (target) {
        const path = [target, ...tail].join('.');
        paths.push({ field, path });
        notes.push(`Обновится путь в источнике «${source.alias}» · ${field.path} → ${path}`);
      } else if (name && !change.parameters.some(param => param.name === name)) {
        notes.push(`Проверьте путь «${field.path}» в источнике «${source.alias}».`);
      }
    }
  }
  return { notes, paths };
}

function planPublication(store, definitions, replacements) {
  const templates = store.templates();
  const versions = new Map(templates.map(item => [item.id, item.version]));
  const published = new Map(templates.filter(item => item.published).map(item => [item.id, item.published]));
  const changes = new Map();
  const review = { templates: [], jobs: [], processings: [] };
  const updates = { jobs: [], processings: [] };
  let jobs;
  for (const next of definitions) {
    const previous = published.get(next.id);
    published.set(next.id, next);
    if (!replacements) validateGraph(next, published);
    if (!previous) {
      // Imported jobs can already point at a draft before its first publication.
      jobs ??= store.jobs();
      if (!jobs.some(job => job.value.entries.some(entry => entry.templateId === next.id))) continue;
    }
    const diff = previous ? compareParameters(previous, next) : { renames: new Map(), changes: ['Первая публикация'] };
    const responseChanged = Boolean(previous && !isDeepStrictEqual(previous.response, next.response));
    if (!diff.changes.length && !responseChanged) continue;
    const version = versions.get(next.id);
    changes.set(next.id, { ...diff, responseChanged, name: next.name, parameters: next.parameters });
    review.templates.push({ name: next.name, version, changes: diff.changes, responseChanged });
  }
  const revision = createHash('sha256');
  // Imports assign fresh IDs to new dependencies on each preview. Compare their
  // effects on local configurations rather than those temporary IDs.
  if (!replacements) {
    revision.update(stringify(definitions));
    revision.update(stringify(definitions.map(item => versions.get(item.id))));
  }
  if (!changes.size) {
    if (!replacements) review.revision = revision.digest('hex');
    return { review, updates };
  }

  const affected = new Set(changes.keys());
  for (const key of affected) {
    for (const template of published.values()) {
      if (liveDependencies(template).includes(key)) affected.add(template.id);
    }
  }
  const day = new Date();
  for (const job of jobs ?? store.jobs()) {
    if (replacements?.jobs.some(item => item.id === job.id)) continue;
    if (!job.value.entries.some(entry => affected.has(entry.templateId))) continue;
    revision.update(stringify(job.value));
    const moves = [];
    const entries = job.value.entries.map((entry, index) => {
      const change = changes.get(entry.templateId);
      if (!change?.renames.size) return entry;
      let original;
      try { original = jobValues(entry.values); }
      catch (error) {
        if (!(error instanceof InputError)) throw error;
        return entry; // The validation below will flag this source without overwriting it.
      }
      const migrated = moveValues(original, change.renames);
      if (!migrated.moves.length) return entry;
      moves.push(`Источник ${index + 1} · ${migrated.moves.join(', ')}`);
      return { ...entry, values: stringify(migrated.values) };
    });
    const value = { ...job.value, entries };
    const issues = parameterIssues(value, published, day);
    if (moves.length) {
      value.previousParameters = backupParameters(job.value);
      updates.jobs.push({ owner: job.owner, value });
    }
    review.jobs.push({ name: job.value.name, folder: job.value.folder, scheduled: Boolean(value.schedule), moves, issues });
  }
  const recipes = new Map(store.processings().map(item => [item.id, item]));
  for (const processing of recipes.values()) {
    if (replacements?.processings.some(item => item.id === processing.id)) continue;
    const { notes, paths } = reviewProcessing(processing, changes, id => recipes.get(id));
    if (notes.length) {
      revision.update(stringify(processing));
      review.processings.push({ name: processing.name, notes });
    }
    if (paths.length) {
      for (const { field, path } of paths) field.path = path;
      updates.processings.push(processing);
    }
  }
  revision.update(stringify(review));
  review.revision = revision.digest('hex');
  return { review, updates };
}

function applyParameterUpdates(store, updates) {
  for (const { value, owner } of updates.jobs) store.putJob(value, owner, true);
  for (const processing of updates.processings) store.putProcessing(processing);
}

module.exports = { applyParameterUpdates, backupParameters, parameterIssues, planPublication, suggestParameters };

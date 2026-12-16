const { pathParts } = require('./json.cjs');
const { demand } = require('./model.cjs');
const { workbookSheetId, workbookSourceIndex } = require('./workbook-processing.cjs');

function processingSheets(processing) {
  if (processing.scope !== 'workbook') return [{ id: 'result', name: processing.name, columns: processing.columns }];
  return processing.sheets.map((sheet, index) => ({ ...sheet, id: workbookSheetId(sheet, index) }));
}

function processingSheet(processing, sheetId) {
  const sheets = processingSheets(processing);
  const sheet = sheetId === undefined && sheets.length === 1 ? sheets[0] : sheets.find(item => item.id === sheetId);
  demand(sheet, `Выберите доступный лист результата обработки «${processing.name}».`);
  return sheet;
}

function resultColumns(columns) {
  return columns.map(column => {
    const relative = column.path.match(/^\$(item|parent)(\.|$)/);
    const path = relative ? column.path.slice(relative[0].length) : column.path;
    // Пути отличаются при одинаковых заголовках и сохраняются при перестановке колонок.
    const parts = pathParts(path).map(part => part.replaceAll('~', '~0').replaceAll('/', '~1'));
    const key = relative ? ['', relative[1], ...parts].join('/') : parts.join('/') || '/';
    return { ...column, key };
  });
}

function processingDependencies(processing, lookup) {
  const found = new Map([[processing.id, processing]]);
  for (const item of found.values()) {
    for (const source of item.sources ?? []) {
      if (!source.processingId || found.has(source.processingId)) continue;
      const target = lookup(source.processingId);
      if (target) found.set(target.id, target);
    }
  }
  return [...found.values()].slice(1);
}

function processingTemplates(processing, lookup = () => undefined) {
  return [...new Set([processing, ...processingDependencies(processing, lookup)].flatMap(item =>
    item.scope === 'workbook' ? item.sources.flatMap(source => source.templateId ? [source.templateId] : []) : [item.templateId]))];
}

const stepPaths = {
  filter: step => [step.path],
  validate: step => step.checks.flatMap(check => [check.path, check.endPath]),
  expandArray: step => [step.path],
  expandObjects: step => step.variants.map(item => item.path),
  copy: step => step.fields.map(field => field.from),
  join: step => step.keys.map(key => key.left),
  collect: step => [step.path],
  distinct: step => step.keys.map(key => key.path),
  allocate: step => [step.items, step.details, ...step.metrics.map(metric => metric.total)],
  group: step => [...step.keys.map(key => key.path), ...step.metrics.map(metric => metric.path), step.uniform],
};

function checkResultFields(processing, fields) {
  if (!fields.size) return;
  function check(alias, paths, location) {
    const keys = fields.get(alias);
    if (!keys) return;
    for (const path of paths) {
      if (path === undefined) continue;
      const [key] = pathParts(path);
      demand(!key || keys.has(key),
        `В обработке «${processing.name}» в ${location} нет поля «${path}» набора «${alias}». Проверьте колонки выбранного результата.`);
    }
  }
  for (const [index, step] of (processing.steps ?? []).entries()) {
    const location = `шаге ${index + 1}`;
    check(step.input, stepPaths[step.type](step), location);
    if (step.type === 'join') check(step.right, step.keys.map(key => key.right), location);
    const input = fields.get(step.input);
    if (!input) continue;
    const names = step.type === 'group' ? [...step.keys, ...step.metrics].map(field => field.name)
      : step.type === 'copy' ? [...(step.keepOriginal ? input : []), ...step.fields.map(field => field.to)]
        : [...input, step.as, step.labelAs].filter(Boolean);
    fields.set(step.output, new Set(names));
  }
  for (const sheet of processing.sheets ?? []) {
    const paths = sheet.columns.flatMap(({ path }) => {
      if (path === '$item' || path.startsWith('$item.')) return [];
      if (path === '$parent' || path.startsWith('$parent.')) return [path.replace(/^\$parent\.?/, '')];
      return sheet.expand !== undefined && sheet.separate ? [] : [path];
    });
    check(sheet.input, [sheet.expand, ...paths], `листе «${sheet.name}»`);
  }
}

function workbookPlan(processing, lookup, sources) {
  const dependencies = new Map();
  const visiting = new Map();
  const templateIds = new Set();
  const sourceIndices = new Set();

  function bindTemplate(source) {
    templateIds.add(source.templateId);
    if (!sources) return;
    const index = workbookSourceIndex(source, sources);
    sourceIndices.add(index);
    return index;
  }

  function bindWorkbook(item) {
    visiting.set(item.id, item.name);
    const fields = new Map();
    const bindings = Object.fromEntries(item.sources.map(source => {
      if (!source.processingId) return [source.alias, bindTemplate(source)];
      const upstream = source.processingId === processing.id ? processing : lookup(source.processingId);
      demand(upstream, `В обработке «${item.name}» отсутствует источник «${source.alias}».`);
      demand(!visiting.has(upstream.id),
        `Цикл обработок. ${[...visiting.values(), upstream.name].join(' → ')}.`);
      const sheet = processingSheet(upstream, source.sheetId);
      fields.set(source.alias, new Set(resultColumns(sheet.columns).map(column => column.key)));
      const isWorkbook = upstream.scope === 'workbook';
      demand(!isWorkbook || source.occurrence === undefined, 'Номер источника задаётся для шаблона или обработки одного источника.');
      const sourceIndex = isWorkbook ? undefined : bindTemplate({ ...source, templateId: upstream.templateId });
      const key = isWorkbook ? upstream.id : `${upstream.id}:${sourceIndex ?? ''}`;
      if (!dependencies.has(key)) {
        dependencies.set(key, isWorkbook ? { processing: upstream, bindings: bindWorkbook(upstream) }
          : { processing: upstream, sourceIndex });
      }
      return [source.alias, { key, sheetId: sheet.id }];
    }));
    checkResultFields(item, fields);
    visiting.delete(item.id);
    return bindings;
  }

  const bindings = bindWorkbook(processing);
  return { processing, bindings, dependencies: Object.fromEntries(dependencies),
    templateIds: [...templateIds], sourceIndices: [...sourceIndices] };
}

module.exports = { processingDependencies, processingSheet, processingSheets, processingTemplates, resultColumns, workbookPlan };

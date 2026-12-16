const workbookStepNames = {
  join: 'Соединение наборов',
  collect: 'Список значений в одной ячейке',
  distinct: 'Удаление дублей',
  allocate: 'Распределение показателей по детализации',
  group: 'Группировка и итоги',
};

const keyTypes = [['exact', 'По значению и типу'], ['integer', 'Как целое число'], ['text', 'Как текст']];
const groupOperations = [['sum', 'Сумма'], ['count', 'Количество строк'], ['countDistinct', 'Количество разных значений'],
  ['min', 'Минимум'], ['max', 'Максимум']];

function workbookFields(value, definitions) {
  const controls = Object.fromEntries(definitions.map(([key, , placeholder]) => [key, input(value[key] ?? '', { placeholder })]));
  return { node: fields(definitions.map(([key, label, , load]) => load
    ? processingPathField(label, controls[key], () => load(controls)) : field(label, controls[key]))),
    inputs: controls,
    value: () => Object.fromEntries(Object.entries(controls).map(([key, control]) => [key, control.value])) };
}

function workbookStepControls(step, dataset, lookup) {
  const pick = (label, control, hint) => processingPathField(label, control, () => lookup(), hint);
  switch (step.type) {
    case 'join': {
      const right = dataset(step.right);
      const as = input(step.as ?? 'match');
      const matches = select([['list', 'Вложить все строки списком'], ['expand', 'Создать строку на каждое совпадение'],
        ['first', 'Взять первое совпадение'], ['unique', 'Взять одно, если совпадения одинаковые']], step.matches ?? 'list');
      const missing = select([['keep', 'Оставить строку'], ['drop', 'Убрать строку'], ['error', 'Считать ошибкой']], step.missing ?? 'keep');
      const keys = processingList(step.keys ?? [{}], key => {
        const paths = workbookFields(key, [['left', 'Ключ во входном наборе', 'advertId', () => lookup()],
          ['right', 'Ключ в справочнике', 'advertId', () => lookup({}, right.value)]]);
        const type = select(keyTypes, key.type ?? 'exact');
        return { node: stack(paths.node, field('Сравнение ключей', type)), value: () => ({ ...paths.value(), type: type.value }) };
      }, () => ({}), 'Добавить ключ');
      return { node: stack(fields(field('Набор-справочник', right), field('Поле для совпадений', as)), keys.node,
        fields(field('Если совпадений несколько', matches), field('Если совпадения нет', missing))),
      value: () => ({ right: right.value, keys: keys.value(), as: as.value, matches: matches.value, missing: missing.value }) };
    }
    case 'collect': {
      const controls = workbookFields({ as: 'list', separator: ', ', ...step }, [['path', 'Путь к массиву', 'items', () => lookup({ kind: 'array' })],
        ['value', 'Путь к значению внутри элемента', 'item.nmId', fields => lookup({ kind: 'item', path: fields.path.value })],
        ['as', 'Имя выходного поля'], ['separator', 'Разделитель'],
        ['missing', 'Подпись для пустого значения']]);
      const unique = checkbox('Оставить только разные значения', step.unique !== false);
      return { node: stack(controls.node, unique.label), value: () => ({ ...controls.value(), unique: unique.control.checked }) };
    }
    case 'distinct': {
      const keys = processingList(step.keys ?? [{}], key => {
        const path = input(key.path ?? '', { placeholder: 'advertId' });
        const type = select(keyTypes, key.type ?? 'exact');
        return { node: fields(pick('Путь к полю', path), field('Сравнение ключей', type)),
          value: () => ({ path: path.value, type: type.value }) };
      }, () => ({}), 'Добавить ключ');
      return { node: keys.node, value: () => ({ keys: keys.value() }) };
    }
    case 'allocate': {
      const itemFields = fields => lookup({ kind: 'item', path: fields.items.value });
      const controls = workbookFields({ as: 'allocated', unknown: 'Группа не определена', mixed: 'Несколько групп', ...step }, [
        ['items', 'Путь к массиву объектов', 'items', () => lookup({ kind: 'array' })], ['itemKey', 'Ключ объекта', 'item.nmId', itemFields],
        ['label', 'Поле с группой объекта', 'product.brand', itemFields],
        ['details', 'Путь к детализации показателей', 'days.apps.nms', () => lookup({ kind: 'details' })],
        ['detailKey', 'Ключ в детализации', 'nmId', fields => lookup({ kind: 'detail', path: fields.details.value })],
        ['as', 'Имя поля с результатом'],
        ['unknown', 'Подпись при неизвестной группе'], ['mixed', 'Подпись при нескольких группах'],
      ]);
      const multiple = select([['reconcile', 'Распределить, если детализация сходится с итогом'],
        ['combine', 'Отнести всю сумму в общую группу']], step.multiple ?? 'reconcile');
      const metrics = processingList(step.metrics ?? [{}], metric => workbookFields(metric, [
        ['total', 'Поле с общим показателем', 'views', () => lookup()],
        ['detail', 'Поле показателя в детализации', 'views', () => lookup({ kind: 'detail', path: controls.inputs.details.value })],
        ['name', 'Имя показателя результата'],
      ]), () => ({}), 'Добавить показатель');
      return { node: stack(controls.node, field('Если групп несколько', multiple), metrics.node),
        value: () => ({ ...controls.value(), multiple: multiple.value, metrics: metrics.value() }) };
    }
    case 'group': {
      const keys = processingList(step.keys ?? [], key => workbookFields(key, [['path', 'Путь к полю', 'brand', () => lookup()], ['name', 'Имя поля результата']]),
        () => ({}), 'Добавить поле группировки');
      const metrics = processingList(step.metrics ?? [{}], metric => {
        const op = select(groupOperations, metric.op ?? 'sum');
        const path = input(metric.path ?? '', { placeholder: 'allocated.views' });
        const name = input(metric.name ?? '');
        const pathField = pick('Путь к показателю', path);
        const displayPath = () => { pathField.hidden = op.value === 'count'; };
        displayPath();
        op.addEventListener('change', displayPath);
        return { node: fields(field('Операция', op), field('Имя поля результата', name), pathField),
          value: () => ({ op: op.value, name: name.value, ...(op.value !== 'count' ? { path: path.value } : {}) }) };
      }, () => ({}), 'Добавить показатель');
      const uniform = input(step.uniform ?? '', { placeholder: 'currency' });
      return { node: stack(h('strong', {}, 'Группировать по'), keys.node, h('strong', {}, 'Рассчитать'), metrics.node,
        pick('Поле, значение которого должно совпадать во всех строках', uniform, 'Например, валюта. Оставьте пустым, если проверка не нужна.')),
      value: () => ({ keys: keys.value(), metrics: metrics.value(), ...(uniform.value ? { uniform: uniform.value } : {}) }) };
    }
  }
}

function workbookSourceChoices(templates, processings, currentId) {
  return [
    ...templates.map(template => ({ template, ref: { templateId: template.id },
      name: template.archived ? `${template.name} (архив)` : template.name,
      trail: ['Шаблоны запросов', template.connection, ...(template.folder ?? '').split('/').filter(Boolean)] })),
    ...processings.filter(item => item.id !== currentId).flatMap(processing => {
      const sheets = processing.scope === 'workbook' ? processing.sheets : [{ id: 'result', name: 'Результат' }];
      const trail = ['Обработки', ...(processing.folder ?? '').split('/').filter(Boolean), processing.name];
      return sheets.map(sheet => ({ trail, name: sheet.name, processing,
        ref: { processingId: processing.id, sheetId: sheet.id } }));
    }),
  ].map(item => ({ ...item, path: [...item.trail, item.name].filter(Boolean).join(' / ') }));
}

function chooseWorkbookSource(choices, selected, control, onSelect) {
  const titleId = `source-picker-${++fieldCount}`;
  const search = input('', { type: 'search', autofocus: true, placeholder: 'Подключение, папка, шаблон, обработка или лист' });
  const list = h('div', { class: 'field-options source-tree' });
  const status = h('p', { class: 'caption', 'aria-live': 'polite' });
  const panel = h('dialog', { class: 'field-picker', 'aria-labelledby': titleId },
    h('div', { class: 'dialog-head' }, h('h2', { id: titleId }, 'Выбор источника'),
      btn('Закрыть', () => panel.close(), 'compact ghost')),
    h('div', { class: 'dialog-body' }, field('Поиск источника', search), list, status));

  function show() {
    const query = search.value.trim().toLocaleLowerCase('ru');
    const matches = choices.filter(item => item.path.toLocaleLowerCase('ru').includes(query));
    const tree = folderTree(matches, [], item => item.trail.filter(Boolean));
    const draw = (node, trail = []) => [
      ...[...node.children].map(([name, child]) => {
        const path = [...trail, name];
        const containsSelection = path.every((part, index) => part === selected?.trail[index]);
        return h('details', { open: Boolean(query) || path.length === 1 || containsSelection },
          h('summary', {}, name), h('div', { class: 'source-tree-children' }, draw(child, path)));
      }),
      ...node.items.map(item => h('button', { type: 'button', class: 'field-option', 'aria-pressed': String(item === selected),
        onclick: () => { onSelect(item); panel.close(); } }, item.name)),
    ];
    list.replaceChildren(...draw(tree));
    status.textContent = matches.length ? '' : query ? 'Источников по этому запросу нет.' : 'Нет доступных источников.';
  }
  panel.addEventListener('close', () => {
    panel.remove();
    if (control.isConnected) control.focus({ preventScroll: true });
  }, { once: true });
  search.addEventListener('input', show);
  show();
  document.body.append(panel);
  panel.showModal();
}

function workbookBuilder(recipe, templates, currentId, onSourcesChanged) {
  const datasetOptions = h('datalist', { id: `dataset-names-${++fieldCount}` });
  const dataset = value => input(value, { list: datasetOptions.id, placeholder: 'source1' });
  const datasetName = (value = '') => input(value, { 'data-dataset-name': '', placeholder: 'brandMetrics' });
  const choices = workbookSourceChoices(templates, state.workspace.processings, currentId);
  const load = (before, selection, alias) => call('processingFields', {
    sources: sources.value(), steps: steps.value({ before, fieldsOnly: true }), selection, alias,
  });

  const sheets = processingList(recipe.sheets, (sheet, open) => {
    const id = sheet.id ?? crypto.randomUUID();
    const name = input(sheet.name);
    const from = dataset(sheet.input);
    const expand = checkbox('Развернуть массив на листе', sheet.expand !== undefined);
    const path = input(sheet.expand ?? '', { placeholder: 'days' });
    const separate = checkbox('Использовать поля элемента и $parent для исходной строки', sheet.separate);
    const expansion = stack(processingPathField('Путь к массиву', path, () => load(undefined, { kind: 'array' }, from.value),
      'Для массива в корне оставьте пустым или укажите $.'), separate.label);
    const displayExpansion = () => { expansion.hidden = !expand.control.checked; };
    displayExpansion();
    expand.control.addEventListener('change', displayExpansion);
    const columns = processingColumns(sheet.columns ?? [], () => load(undefined,
      { kind: 'column', path: expand.control.checked ? path.value : undefined }, from.value));
    const summary = h('summary');
    const suffix = h('span', { class: 'caption recipe-output' }, name.value);
    name.addEventListener('input', () => { suffix.textContent = name.value; });
    return { title: 'Лист', summary, summarySuffix: suffix,
      node: h('details', { open }, summary, stack(fields(field('Название листа', name), field('Набор для листа', from)),
        expand.label, expansion, h('details', { class: 'fold recipe-columns' }, h('summary', {}, 'Колонки листа'), columns.node))),
      value: () => ({ id, name: name.value, input: from.value, columns: columns.value(),
        ...(expand.control.checked ? { expand: path.value, separate: separate.control.checked } : {}) }) };
  }, () => ({ name: 'Результат', columns: [{ path: '$', name: 'Запись' }] }), 'Добавить лист');
  const sheetsFold = h('details', { class: 'fold' }, h('summary', {}, 'Листы результата'), sheets.node);

  const sources = processingList(recipe.sources, source => {
    const alias = datasetName(source.alias);
    const matching = choices.filter(item => source.processingId
      ? item.ref.processingId === source.processingId && (source.sheetId === undefined || item.ref.sheetId === source.sheetId)
      : item.ref.templateId && item.ref.templateId === source.templateId);
    let selected = matching.length === 1 ? matching[0] : undefined;
    const previous = source.processingId ? { processingId: source.processingId, sheetId: source.sheetId }
      : { templateId: source.templateId ?? '' };
    const sourcePath = h('small', { class: 'caption source-path', 'aria-live': 'polite' });
    const occurrence = input(source.occurrence === undefined ? '' : JSON.stringify(source.occurrence), { type: 'number', min: 1, max: 30 });
    const occurrenceField = field('Номер источника с этим шаблоном', occurrence, 'Заполните, если один шаблон используется в выгрузке несколько раз.');
    const allRows = checkbox('Читать все строки, включая дубли из разных ответов', source.allRows);
    const request = processingList(source.requestFields ?? [], item => workbookFields(item, [
      ['path', 'Имя или путь к параметру формы', 'beginDate'], ['name', 'Имя поля внутри request', 'beginDate'],
    ]), () => ({}), 'Добавить поле запроса');
    const importSheets = btn('Добавить листы этого шаблона', () => {
      if (!selected?.template || !alias.value) throw new Error('Выберите шаблон и введите имя набора.');
      const { name, sheetDefaults: response } = selected.template;
      const columns = items => items.length ? items : [{ path: '$', name: 'Запись' }];
      sheets.append([{ name, input: alias.value, columns: columns(response.columns), expand: response.expand },
        ...response.tables.map(table => ({ name: table.name, input: alias.value, columns: columns(table.columns), expand: table.path, separate: true }))], false);
      sheetsFold.open = true;
    }, 'compact');
    const templateSettings = stack(allRows.label,
      h('details', { class: 'fold' }, h('summary', {}, 'Поля из параметров запроса'), request.node), cluster(importSheets));
    function showSelection() {
      sourcePath.textContent = selected?.path ?? (source.processingId || source.templateId ? 'Сохранённый источник недоступен.' : 'Источник ещё не выбран.');
      occurrenceField.hidden = !selected || selected.processing?.scope === 'workbook';
      templateSettings.hidden = !selected?.template;
    }
    const pick = btn('Выбрать источник', () => chooseWorkbookSource(choices, selected, pick, item => {
      selected = item;
      showSelection();
      onSourcesChanged();
    }), 'compact');
    pick.setAttribute('aria-haspopup', 'dialog');
    alias.addEventListener('change', onSourcesChanged);
    occurrence.addEventListener('change', onSourcesChanged);
    showSelection();
    return { node: stack(fields(field('Имя набора', alias), h('div', { class: 'field' },
      h('span', {}, 'Источник данных'), sourcePath, cluster(pick))), occurrenceField, templateSettings),
    value: () => {
      const ref = selected?.ref ?? previous;
      return { alias: alias.value, ...ref,
        ...(ref.templateId !== undefined ? { allRows: allRows.control.checked, requestFields: request.value() } : {}),
        ...(occurrence.value && selected?.processing?.scope !== 'workbook' ? { occurrence: occurrence.valueAsNumber } : {}) };
    } };
  }, () => ({}), 'Добавить источник');

  const stepType = select(Object.entries({ ...stepNames, ...workbookStepNames }));
  const workbook = {
    names: workbookStepNames,
    controls: (step, lookup) => workbookStepControls(step, dataset, lookup),
    datasets: step => {
      const from = dataset(step.input);
      const output = datasetName(step.output);
      const suffix = h('span', { class: 'caption recipe-output' }, output.value);
      output.addEventListener('input', () => { suffix.textContent = output.value; });
      return { node: fields(field('Набор на входе', from), field('Имя результата', output)), suffix, from,
        value: () => ({ input: from.value, output: output.value }) };
    },
  };
  const steps = processingList(recipe.steps, (step, open) => editProcessingStep(step, open, load, workbook), () => ({ type: stepType.value }),
    'Добавить шаг', field('Новый шаг', stepType));
  const node = stack(h('details', { class: 'fold', open: true }, h('summary', {}, 'Источники обработки'), sources.node),
    h('details', { class: 'fold' }, h('summary', {}, 'Шаги обработки'), steps.node), sheetsFold, datasetOptions);
  node.addEventListener('focusin', event => {
    if (event.target.list !== datasetOptions) return;
    const names = new Set([...node.querySelectorAll('[data-dataset-name]')].map(control => control.value).filter(Boolean));
    datasetOptions.replaceChildren(...[...names].map(value => h('option', { value })));
  });
  return { node, value: () => ({ sources: sources.value(), steps: steps.value(), sheets: sheets.value() }) };
}

function showWorkbookPreview(result) {
  const stages = result.stages.map(stage => ({ ...stage, title: `${stage.alias} · ${stage.type === 'source' ? 'Источник' :
    (workbookStepNames[stage.type] ?? stepNames[stage.type])}` }));
  return stack(result.error && h('p', { class: 'notice error' }, result.error),
    table(['Набор и шаг', 'На входе', 'На выходе', 'Без совпадения', 'Конфликты', 'Ошибки'], stages.map(stage => h('tr', {},
      h('td', {}, stage.title, stage.comparisonDate && h('div', { class: 'caption' }, `Дата сравнения ${stage.comparisonDate}`)),
      ...[stage.input, stage.rows, stage.unmatched, stage.conflicts, stage.errors]
        .map(value => h('td', {}, stage.used && value !== undefined ? number.format(value) : '—'))))),
    result.sheets.length > 0 && table(['Лист результата', 'Строк'], result.sheets.map(sheet => h('tr', {},
      h('td', {}, sheet.name), h('td', {}, number.format(sheet.rows))))),
    [...stages, ...result.sheets.map(sheet => ({ ...sheet, title: sheet.name }))].filter(item => item.samples.length)
      .map(item => h('details', { class: 'fold' }, h('summary', {}, `${item.title} · образец`), h('pre', { class: 'pre mono' }, item.samples.join('\n\n')))));
}

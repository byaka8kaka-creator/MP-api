async function exportPackage(selection) {
  if (await call('pack', selection)) showToast('Пакет настроек сохранён.');
}

function connectionLabel(connection) {
  return [connection.name, connection.account, connection.addresses.join(', '), connection.authorized && 'ключ сохранён',
    connection.id.slice(0, 14)].filter(Boolean).join(' · ');
}

async function importPackage() {
  const bundle = await call('import');
  if (!bundle) return;
  const options = { connections: {}, records: { template: {}, processing: {}, job: {} }, jobs: {} };
  const connections = bundle.connections.map(item => {
    const control = select([['', 'Выберите подключение', true], ...item.candidates.map(candidate => [candidate.id, connectionLabel(candidate)]),
      ['$new', 'Создать подключение']], item.selection);
    control.required = true;
    return { item, control };
  });
  const owner = state.user.role === 'admin' && bundle.jobs.length
    ? select(state.workspace.users.map(user => [user.id, user.username]), state.user.id) : null;
  const publish = checkbox('Опубликовать готовые шаблоны из пакета');
  const jobs = bundle.jobs.map(job => {
    const directory = input('', { placeholder: 'Папка exports приложения' });
    const choose = btn('Выбрать папку', async () => {
      const selected = await call('chooseExportDirectory', { path: directory.value });
      if (selected !== null) directory.value = selected;
    }, 'compact');
    const sources = job.entries.map(entry => ({ entry, raw: textarea(entry.valuesJson, 5, `Параметры ${entry.name}`) }));
    return { job, directory, sources, node: h('details', { class: 'fold' }, h('summary', {}, job.name), stack(
      field('Папка сохранения', directory, 'При пустом поле новая выгрузка использует папку exports. При обновлении сохраняется папка этой выгрузки.', choose),
      job.schedule && h('p', { class: 'caption' }, `Расписание ${scheduleLabel(job.schedule)} будет выключено при импорте.`),
      sources.map(({ entry, raw }) => field(`Параметры запуска · ${entry.name}`, raw)),
    )) };
  });

  const getReview = () => call('previewImport', { id: bundle.id, options });
  function showSetup() {
    formModal('Импорт пакета', [
      h('p', { class: 'mono' }, bundle.filename),
      connections.map(({ item, control }) => field(item.name, control, item.addresses.join(', '))),
      owner && field('Владелец новых выгрузок', owner),
      bundle.templates.some(item => item.published) && publish.label,
      jobs.length > 0 && h('div', { class: 'stack' }, h('strong', {}, 'Параметры выгрузок на этом компьютере'), jobs.map(item => item.node)),
    ], 'Проверить импорт', async () => {
      options.connections = Object.fromEntries(connections.map(({ item, control }) => [item.id, control.value]));
      options.ownerId = owner?.value;
      options.publish = publish.control.checked;
      options.jobs = Object.fromEntries(jobs.map(({ job, directory, sources }) =>
        [job.id, { directory: directory.value, values: sources.map(({ raw }) => raw.value) }]));
      showReview(await getReview());
    });
  }

  let reviewRequest = 0;
  function showReview(review) {
    options.publicationRevision = review.publication?.revision ?? null;
    const issues = h('div', { class: 'notice error', hidden: !review.issues.length }, review.issues.join(' '));
    const content = stack();
    const groups = [['template', 'Шаблоны запросов', review.templates],
      ['processing', 'Обработки', review.processings], ['job', 'Выгрузки', review.jobs]];
    function recordRow(kind, item) {
      const target = options.records[kind][item.id];
      if (target && (target.action !== item.action || target.action !== 'copy' && target.targetId !== item.targetId)) {
        delete options.records[kind][item.id];
      }
      const label = [item.folder, item.name].filter(Boolean).join(' / ');
      const status = kind === 'template' ? item.publish ? 'Будет опубликован' : item.published ? 'Есть опубликованная версия' : 'Черновик' : '';
      if (!item.candidates.length) return h('div', { class: 'caption' }, label, ' · Создать', status && ` · ${status}`);
      const choices = [['', 'Выберите действие', true], ['copy', 'Создать копию'], ...item.candidates.flatMap(candidate => {
        const name = [candidate.folder, candidate.name].filter(Boolean).join(' / ');
        return [[`use:${candidate.id}`, `Использовать ${name}${candidate.same ? '' : ' (другие настройки)'}`],
          [`update:${candidate.id}`, `Обновить ${name}`]];
      })];
      const selected = item.action === 'copy' ? 'copy' : item.action ? `${item.action}:${item.targetId}` : '';
      const control = select(choices, selected, async () => {
        const [action, targetId] = control.value.split(':');
        if (action) options.records[kind][item.id] = { action, targetId };
        else delete options.records[kind][item.id];
        const generation = ++reviewRequest;
        try {
          const next = await getReview();
          if (generation === reviewRequest && content.isConnected && editor.open) showReview(next);
        } catch (error) {
          if (generation === reviewRequest && content.isConnected) {
            issues.textContent = error.message;
            issues.hidden = false;
          }
        }
      });
      control.required = true;
      return field(label, control, status);
    }
    content.append(
      stack(h('strong', {}, 'Подключения'), review.connections.map(item => h('p', { class: 'caption' }, item.name,
        ' → ', item.action === 'use' ? `Использовать ${item.targetName}` : `Создать ${item.targetName}`))),
      ...groups.filter(([, , items]) => items.length).map(([kind, label, items]) => h('details', { class: 'fold', open: true },
        h('summary', {}, `${label} · ${number.format(items.length)}`), stack(items.map(item => recordRow(kind, item))))),
      ...(review.publication ? [publicationReview(review.publication)] : []),
      issues,
      cluster(btn('Назад', showSetup, 'compact')),
    );
    formModal('Проверка импорта', content, 'Импортировать', async () => {
      const result = await call('applyImport', { id: bundle.id, options });
      if (result.connectionIds.length) state.connectionId = result.connectionIds[0];
      state.showArchivedTemplates = false;
      await refresh(true);
      const page = result.jobs ? 'jobs' : result.processings ? 'processings' : 'templates';
      modal('Импорт завершён', [
        h('p', {}, `Создано подключений ${result.created.connections}, шаблонов ${result.created.templates}, обработок ${result.created.processings}, выгрузок ${result.created.jobs}.`),
        result.jobResults.map(job => stack(h('strong', {}, job.name), job.issues.length
          ? h('ul', {}, job.issues.map(issue => h('li', {}, issue)))
          : h('p', { class: 'caption' }, 'Готова к ручному запуску.'))),
      ], btn(page === 'jobs' ? 'Открыть выгрузки' : page === 'processings' ? 'Открыть обработки' : 'Открыть шаблоны', () => {
        state.page = page;
        editor.close();
        render();
      }, 'primary'));
    });
  }
  showSetup();
}

async function transferConnectionDialog(connection) {
  const plan = await call('connectionTransfer', { connectionId: connection.id });
  if (!plan.targets.length) {
    modal('Перенос шаблонов', h('p', {}, 'Нет подходящего подключения с теми же адресами API и профилями авторизации.'));
    return;
  }
  const target = select(plan.targets.map(item => [item.id, connectionLabel(item)]));
  const groups = [['Шаблоны', plan.templates], ['Обработки', plan.processings], ['Выгрузки', plan.jobs],
    ['Справочники для обновления', plan.dictionaries]];
  formModal('Перенос шаблонов', [
    h('h3', {}, connection.name), field('Подключение для переноса', target, 'Для запросов будут использоваться ключи выбранного подключения.'),
    groups.filter(([, names]) => names.length).map(([label, names]) => h('details', { class: 'fold', open: label === 'Шаблоны' },
      h('summary', {}, `${label} · ${number.format(names.length)}`), h('ul', {}, names.map(name => h('li', {}, name))))),
  ], 'Перенести шаблоны', async () => {
    const count = await call('connectionTransfer', { connectionId: connection.id, targetId: target.value });
    await done(`Перенесено шаблонов ${number.format(count)}.`);
  });
}

function deleteConnectionDialog(connection) {
  formModal('Удалить пустое подключение', [h('p', {}, `Удалить подключение «${connection.name}» и привязанные к нему ключи?`),
    connection.endpoints.map(endpoint => h('p', { class: 'mono' }, endpoint.url))], 'Удалить', async () => {
    await call('deleteConnection', { connectionId: connection.id });
    await done('Подключение удалено.');
  });
}

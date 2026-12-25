function publicationReview(review) {
  const pending = review.jobs.filter(job => job.issues.length);
  const ready = review.jobs.filter(job => !job.issues.length);
  const describeJob = job => h('div', { class: 'recipe-item' },
    h('strong', {}, [job.folder, job.name].filter(Boolean).join(' / '), job.scheduled && ' · по расписанию'),
    job.moves.map(move => h('div', { class: 'caption' }, move)),
    job.issues.map(issue => h('div', {}, issue)));
  return stack(
    review.templates.map(template => stack(
      h('strong', {}, `${template.name} · ${template.version ? 'версия ' + template.version : 'черновик'} → ${template.version + 1}`),
      template.changes.length > 0 && h('ul', {}, template.changes.map(change => h('li', {}, change))),
      template.responseChanged && h('div', { class: 'caption' }, 'Изменились правила обработки ответа.'))),
    review.jobs.length > 0 && h('strong', {}, `Связанных выгрузок — ${review.jobs.length}`),
    review.jobs.some(job => job.moves.length) && h('div', { class: 'caption' },
      'Приложение перенесёт значения переименованных полей. Предыдущие значения останутся в настройках выгрузки.'),
    pending.length > 0 && h('div', { class: 'notice' },
      'Исправьте несовместимые параметры в разделе «Выгрузки». До этого запуск будет недоступен. Старые значения сохранятся.',
      pending.some(job => job.scheduled) && ' Запуски по расписанию завершатся с ошибкой до отправки запросов.'),
    pending.length > 0 && h('details', { class: 'fold', open: true },
      h('summary', {}, `Требуется обновление параметров · ${pending.length}`), stack(pending.map(describeJob))),
    ready.length > 0 && h('details', { class: 'fold', open: ready.length <= 5 },
      h('summary', {}, `Параметры совместимы · ${ready.length}`), stack(ready.map(describeJob))),
    review.processings.length > 0 && h('details', { class: 'fold', open: true },
      h('summary', {}, `Связанные обработки · ${review.processings.length}`),
      stack(review.processings.map(item => h('div', { class: 'recipe-item' },
        h('strong', {}, item.name), item.notes.map(note => h('div', {}, note)))))),
  );
}

async function checkPublication(templateId) {
  const form = editor.querySelector('form');
  const review = await call('previewPublish', { templateId });
  if (!form?.isConnected || !editor.open) return;
  async function publish() {
    const version = await call('publish', { templateId, revision: review.revision });
    const pending = review.jobs.filter(job => job.issues.length).length;
    await done(`Версия ${version} опубликована.` + (pending ? ` Проверьте параметры выгрузок · ${pending}.` : ''));
  }
  if (!review.templates.length) return publish();
  formModal('Проверка перед публикацией', [
    publicationReview(review),
    h('div', { class: 'caption' }, 'При отмене изменения останутся в черновике.'),
    cluster(btn('К черновику', () => modal('Черновик шаблона', form), 'compact')),
  ], 'Опубликовать и обновить', publish);
}

function parameterSyncControls(template, params, backup, index) {
  const panel = h('div', { hidden: true });
  const previous = backup?.entries[index];
  const request = values => call('syncParameters', { templateId: template.id, version: template.version, values });
  function closePanel() {
    panel.hidden = true;
    panel.replaceChildren();
  }
  async function synchronize() {
    const raw = params.value();
    const result = await request(raw);
    if (!result.moves.length && !result.unknown.length) {
      closePanel();
      showToast(result.issue || 'Имена параметров соответствуют шаблону.', Boolean(result.issue));
      return;
    }
    const values = parseEditable(result.json);
    const choices = template.parameters.filter(param => param.reference?.mode !== 'all' && !Object.hasOwn(values, param.name));
    const fields = result.unknown.map(name => {
      const control = select([['', 'Выберите действие', true],
        ...choices.map(param => [param.name, `Перенести в «${param.name}»`]), ['$remove', 'Удалить из выгрузки']]);
      return { name, control };
    });
    function apply() {
      if (params.value() !== raw) throw new Error('Параметры изменились. Повторите синхронизацию.');
      const updated = { ...values };
      for (const { name, control } of fields) {
        const target = control.value;
        if (!target) throw new Error(`Выберите действие для «${name}».`);
        if (target !== '$remove') {
          if (Object.hasOwn(updated, target)) throw new Error(`Параметр «${target}» уже выбран.`);
          updated[target] = updated[name];
        }
        delete updated[name];
      }
      params.set(pretty(updated));
      closePanel();
      showToast('Проверьте значения и сохраните выгрузку.');
    }
    panel.replaceChildren(stack(
      h('strong', {}, 'Синхронизация параметров'),
      result.moves.map(move => h('div', {}, move)),
      result.issue && h('div', { class: 'notice' }, result.issue),
      fields.length > 0 && h('div', { class: 'notice' }, 'Выберите действие для каждого устаревшего поля.'),
      fields.map(({ name, control }) => field(name, control)),
      cluster(btn('Применить к форме', apply, 'compact primary'), btn('Отменить', closePanel, 'compact ghost')),
    ));
    panel.hidden = false;
  }
  return stack(
    cluster(btn('Синхронизировать параметры', synchronize, 'compact')),
    panel,
    previous?.templateId === template.id && h('details', { class: 'fold' },
      h('summary', {}, `Предыдущие параметры · ${time(backup.savedAt)}`),
      stack(h('pre', { class: 'pre mono' }, previous.values), cluster(btn('Вернуть в форму', async () => {
        const restored = await request(previous.values);
        params.set(restored.json);
        closePanel();
        if (restored.unknown.length) showToast('Синхронизируйте устаревшие поля перед сохранением.');
      }, 'compact')))),
  );
}

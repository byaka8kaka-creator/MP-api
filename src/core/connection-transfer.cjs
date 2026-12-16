const { demand, id, validateGraph, validateTemplate } = require('./model.cjs');
const { connectionChoice, connectionMatches, rebindTemplate } = require('./connection-mapping.cjs');
const { processingTemplates } = require('./processing-plan.cjs');

function connectionRecords(store, connectionId) {
  return store.templates().filter(record => record.draft.connectionId === connectionId || record.published?.connectionId === connectionId);
}

function definitionsFor(records, connectionId) {
  return records.flatMap(record => [record.draft, record.published].filter(item => item?.connectionId === connectionId));
}

function inspectConnectionTransfer(store, sourceId) {
  const source = store.connection(id(sourceId));
  demand(source, 'Подключение отсутствует.');
  const records = connectionRecords(store, source.id);
  const definitions = definitionsFor(records, source.id);
  const affected = new Set(records.map(item => item.id));
  const processings = new Map(store.processings().map(item => [item.id, item]));
  const linked = [...processings.values()].filter(item => processingTemplates(item, key => processings.get(key))
    .some(key => affected.has(key)));
  const targets = store.connections().filter(item => item.id !== source.id && connectionMatches(source, item, definitions));
  return { targets: targets.map(item => connectionChoice(store, item)),
    templates: records.map(item => item.draft.name), processings: linked.map(item => item.name),
    jobs: store.jobs().filter(({ value }) => value.entries.some(entry => affected.has(entry.templateId)) ||
      linked.some(item => item.id === value.workbookProcessingId)).map(({ value }) => value.name),
    dictionaries: records.filter(item => store.dictionary(item.id)).map(item => item.draft.name) };
}

function transferConnection(store, sourceId, targetId) {
  return store.transaction(() => {
    const source = store.connection(id(sourceId));
    const target = store.connection(id(targetId));
    demand(source && target && source.id !== target.id, 'Выберите другое подключение.');
    const records = store.templates();
    const moved = [];
    function transfer(definition) {
      if (definition?.connectionId !== source.id) return definition;
      const rebound = rebindTemplate(definition, source, target);
      demand(rebound, `Сопоставьте адрес и профиль шаблона «${definition.name}».`);
      return validateTemplate(rebound, target);
    }
    for (const record of records) {
      const draft = transfer(record.draft);
      const published = transfer(record.published);
      if (draft !== record.draft || published !== record.published) moved.push({ id: record.id, draft, published,
        writeVersion: published !== record.published });
    }
    demand(moved.length, 'В подключении нет шаблонов для переноса.');
    const drafts = new Map(records.map(item => [item.id, item.draft]));
    const published = new Map(records.filter(item => item.published).map(item => [item.id, item.published]));
    for (const item of moved) {
      drafts.set(item.id, item.draft);
      if (item.published) published.set(item.id, item.published);
    }
    for (const item of moved) {
      validateGraph(item.draft, drafts);
      if (item.writeVersion) validateGraph(item.published, published);
    }
    for (const item of moved) {
      store.putDraft(item.draft);
      store.linkSample(item.id, null);
      if (item.writeVersion) {
        store.publish(item.id, item.published);
        store.clearDictionary(item.id);
      }
    }
    store.moveConnectionMetadata(source.id, target.id);
    return moved.length;
  });
}

function deleteEmptyConnection(store, connectionId) {
  store.transaction(() => {
    const key = id(connectionId);
    demand(store.connection(key), 'Подключение отсутствует.');
    demand(!connectionRecords(store, key).length, 'Сначала перенесите шаблоны этого подключения.');
    const active = store.activeRuns().some(({ id }) => store.run(id)?.snapshot.sources.some(source => source.connection?.id === key));
    demand(!active, 'Дождитесь завершения запусков этого подключения.');
    store.removeConnection(key);
  });
}

module.exports = { deleteEmptyConnection, inspectConnectionTransfer, transferConnection };

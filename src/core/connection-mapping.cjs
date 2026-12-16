const { isDeepStrictEqual } = require('node:util');
const { profileFor } = require('./model.cjs');

function address(value) {
  return value?.replace(/\/$/, '');
}

function headers(profile) {
  return (profile?.headers ?? []).map(header => ({ ...header, name: header.name.toLowerCase() }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

function rebindTemplate(template, source, target) {
  const endpoint = source.endpoints.find(item => item.id === template.endpointId);
  if (!endpoint) return;
  const environments = endpoint.sandbox ? ['production', 'sandbox'] : ['production'];
  const expected = environments.map(environment => headers(profileFor({ template, connection: source, environment }).profile));
  const matches = [];
  for (const candidate of target.endpoints) {
    if (address(endpoint.url) !== address(candidate.url) ||
      endpoint.sandbox && address(endpoint.sandbox) !== address(candidate.sandbox)) continue;
    const profiles = new Set([template.profileId, undefined, ...target.profiles.map(profile => profile.id)]);
    for (const profileId of profiles) {
      if (profileId !== undefined && !target.profiles.some(profile => profile.id === profileId)) continue;
      const rebound = { ...template, connectionId: target.id, endpointId: candidate.id, profileId };
      if (environments.every((environment, index) =>
        isDeepStrictEqual(headers(profileFor({ template: rebound, connection: target, environment }).profile), expected[index]))) {
        matches.push(rebound);
        break;
      }
    }
  }
  return matches.find(item => item.endpointId === endpoint.id) ?? (matches.length === 1 ? matches[0] : undefined);
}

function connectionMatches(source, target, templates) {
  const required = templates.length ? templates : source.endpoints.map(endpoint => ({ endpointId: endpoint.id }));
  return required.every(template => rebindTemplate(template, source, target));
}

function connectionChoice(store, connection) {
  return { id: connection.id, name: connection.name, account: connection.account,
    addresses: connection.endpoints.map(endpoint => endpoint.url),
    authorized: connection.endpoints.some(endpoint => connection.profiles.some(profile =>
      ['production', 'sandbox'].some(environment => {
        const secret = store.secretRef(connection.id, endpoint.id, profile.id, environment);
        return secret && (!secret.expires || secret.expires > Date.now());
      }))) };
}

module.exports = { connectionChoice, connectionMatches, rebindTemplate };

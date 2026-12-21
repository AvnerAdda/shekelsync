/**
 * Pension provider registry. Each module follows the contract in ../models.js.
 * Required lazily so a broken provider module can't take the API server down.
 */

const PROVIDERS = Object.freeze({
  haphoenix: { nameHe: 'הפניקס', nameEn: 'The Phoenix', load: () => require('./haphoenix.js') },
  migdal: { nameHe: 'מגדל', nameEn: 'Migdal', load: () => require('./migdal.js') },
});

const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

/** Phoenix texts the code to a number the user types; Migdal texts the number on file. */
const PROVIDERS_NEEDING_PHONE = new Set(['haphoenix']);

function isKnownProvider(provider) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, provider);
}

function createProviderClient(provider, deps = {}) {
  if (!isKnownProvider(provider)) {
    throw new Error(`Unknown pension provider: ${provider}`);
  }
  return PROVIDERS[provider].load().createProvider(deps);
}

function describeProviders() {
  return PROVIDER_IDS.map((id) => ({
    id,
    nameHe: PROVIDERS[id].nameHe,
    nameEn: PROVIDERS[id].nameEn,
    needsPhoneNumber: PROVIDERS_NEEDING_PHONE.has(id),
  }));
}

module.exports = { PROVIDER_IDS, isKnownProvider, createProviderClient, describeProviders, PROVIDERS_NEEDING_PHONE };

// Provenance is bound to the exact object returned by a checked-in official
// adapter factory. Adapter-controlled string or boolean fields never grant it.
const TRUSTED_ADAPTERS = new WeakMap();

export const createTrustedCollabAdapter = (
  adapter,
  { fenceCustody = null } = {},
) => {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new TypeError('trusted adapter must be an object');
  }
  if (typeof adapter.adapterId !== 'string' || adapter.adapterId === '') {
    throw new TypeError('trusted adapter requires adapterId');
  }
  if (fenceCustody !== null && fenceCustody !== 'context') {
    throw new TypeError('unsupported trusted adapter fence custody');
  }
  const trusted = Object.freeze(adapter);
  TRUSTED_ADAPTERS.set(trusted, Object.freeze({
    adapterId: trusted.adapterId,
    fenceCustody,
  }));
  return trusted;
};

export const transferTrustedCollabAdapter = (source, target) => {
  const authority = TRUSTED_ADAPTERS.get(source);
  if (!authority) return target;
  if (
    !target
    || typeof target !== 'object'
    || target.adapterId !== authority.adapterId
    || target.fenceCustody !== authority.fenceCustody
  ) {
    throw new TypeError('trusted adapter transfer must preserve identity fields');
  }
  TRUSTED_ADAPTERS.set(target, authority);
  return target;
};

export const trustedCollabAdapterFenceCustody = (adapter) => {
  const authority = TRUSTED_ADAPTERS.get(adapter);
  if (!authority || adapter.adapterId !== authority.adapterId) return null;
  return authority.fenceCustody;
};

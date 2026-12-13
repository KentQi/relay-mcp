export const restrictCapabilityOperations = (
  capability,
  allowedOperations,
) => {
  if (
    !capability
    || typeof capability !== 'object'
    || !Array.isArray(capability.operations)
  ) {
    return capability;
  }
  const allowed = new Set(allowedOperations);
  return {
    ...capability,
    operations: [...new Set(capability.operations)].filter(
      (operation) => allowed.has(operation),
    ),
  };
};

const restrictProbeReceipt = (receipt, allowedOperations) => {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return receipt;
  }
  const restricted = Array.isArray(receipt.operations)
    ? restrictCapabilityOperations(receipt, allowedOperations)
    : { ...receipt };
  if (receipt.capability && typeof receipt.capability === 'object') {
    restricted.capability = restrictCapabilityOperations(
      receipt.capability,
      allowedOperations,
    );
  }
  if (receipt.result?.capability && typeof receipt.result.capability === 'object') {
    restricted.result = {
      ...receipt.result,
      capability: restrictCapabilityOperations(
        receipt.result.capability,
        allowedOperations,
      ),
    };
  }
  return restricted;
};

export const adapterOwnDataValue = (adapter, property) => {
  if (!adapter || typeof adapter !== 'object' || typeof property !== 'string') {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(adapter, property);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
};

export const adapterOwnOperation = (adapter, operation) => {
  if (!adapter || typeof adapter !== 'object' || typeof operation !== 'string') {
    return null;
  }
  const value = adapterOwnDataValue(adapter, operation);
  return typeof value === 'function'
    ? value
    : null;
};

const defineOwnDataProperty = (target, property, value) => {
  Object.defineProperty(target, property, {
    configurable: false,
    enumerable: true,
    writable: false,
    value,
  });
};

export const createAdapterCapabilityFacade = (
  adapter,
  capability,
  allowedOperations,
) => {
  if (
    !adapter
    || typeof adapter !== 'object'
    || !capability
    || !Array.isArray(capability.operations)
    || !Array.isArray(allowedOperations)
  ) {
    throw new TypeError('adapter capability facade requires an adapter and operations');
  }
  const allowed = [...new Set(allowedOperations)];
  if (
    allowed.length === 0
    || allowed.some((operation) => (
      typeof operation !== 'string'
      || !capability.operations.includes(operation)
    ))
  ) {
    throw new TypeError('restricted adapter operations must be a non-empty measured subset');
  }
  const facade = Object.create(null);
  for (const field of ['adapterId', 'binary', 'transport', 'fenceCustody']) {
    defineOwnDataProperty(facade, field, adapterOwnDataValue(adapter, field));
  }
  const getCapability = adapterOwnOperation(adapter, 'getCapability');
  if (getCapability) {
    defineOwnDataProperty(facade, 'getCapability', () => {
      const current = getCapability.call(adapter);
      const restrict = (value) =>
        restrictCapabilityOperations(value, allowed);
      return typeof current?.then === 'function'
        ? current.then(restrict)
        : restrict(current);
    });
  }
  for (const operation of allowed) {
    const own = adapterOwnOperation(adapter, operation);
    if (!own) {
      throw new TypeError(`restricted adapter operation is not an own method: ${operation}`);
    }
    const invoke = own.bind(adapter);
    defineOwnDataProperty(facade, operation, operation === 'probe'
      ? async (...args) =>
          restrictProbeReceipt(await invoke(...args), allowed)
      : invoke);
  }
  return Object.freeze(facade);
};

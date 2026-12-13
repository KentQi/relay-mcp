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

export const createAdapterCapabilityFacade = (adapter, capability) => {
  if (
    !adapter
    || typeof adapter !== 'object'
    || !capability
    || !Array.isArray(capability.operations)
  ) {
    throw new TypeError('adapter capability facade requires an adapter and operations');
  }
  const allowed = [...capability.operations];
  const facade = {
    adapterId: adapter.adapterId,
    binary: adapter.binary,
    transport: adapter.transport,
    fenceCustody: adapter.fenceCustody,
  };
  if (typeof adapter.getCapability === 'function') {
    facade.getCapability = () => {
      const current = adapter.getCapability();
      const restrict = (value) =>
        restrictCapabilityOperations(value, allowed);
      return typeof current?.then === 'function'
        ? current.then(restrict)
        : restrict(current);
    };
  }
  for (const operation of allowed) {
    if (typeof adapter[operation] !== 'function') continue;
    const invoke = adapter[operation].bind(adapter);
    facade[operation] = operation === 'probe'
      ? async (...args) =>
          restrictProbeReceipt(await invoke(...args), allowed)
      : invoke;
  }
  return Object.freeze(facade);
};

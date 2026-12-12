const sqlite = await import('node:sqlite').catch((error) => {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
  return null;
});

export const DatabaseSync = sqlite?.DatabaseSync ?? null;

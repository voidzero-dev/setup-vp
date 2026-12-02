export function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

export function isMapping(value: unknown): value is object {
  return isObject(value) && !Array.isArray(value);
}

/** Narrow a field in an untrusted JSON or YAML object before reading it. */
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The check establishes that the key exists. Its value still needs validation.
export function hasField<K extends string>(value: unknown, key: K): value is Record<K, unknown> {
  return isObject(value) && Object.hasOwn(value, key);
}

export function stringField(value: unknown, ...path: Array<string>): string | undefined {
  for (const key of path) {
    if (!hasField(value, key)) {
      return undefined;
    }
    value = value[key];
  }
  return typeof value === "string" ? value : undefined;
}

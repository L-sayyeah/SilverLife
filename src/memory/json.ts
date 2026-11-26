export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Checkpoint 只保存 JSON 数据，拒绝被 stringify 静默丢弃或改变的值。 */
export function jsonClone<T>(value: T): T {
  const seen = new Set<object>();
  function validate(item: unknown, depth: number): void {
    if (depth > 100) throw new Error("JSON data exceeds nesting limit");
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (typeof item !== "object" || item === null)
      throw new Error("Expected serializable JSON data");
    if (seen.has(item)) throw new Error("Circular JSON data");
    const prototype = Object.getPrototypeOf(item);
    const array = Array.isArray(item);
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    ) {
      throw new Error("Checkpoint cannot contain service objects");
    }
    if (Object.getOwnPropertySymbols(item).length)
      throw new Error("JSON data cannot contain symbols");
    seen.add(item);
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (array && Object.keys(descriptors).length !== item.length + 1)
      throw new Error("JSON arrays cannot contain holes or extra properties");
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (array && key === "length") continue;
      if (!descriptor.enumerable || !("value" in descriptor))
        throw new Error("JSON data cannot contain accessors or hidden properties");
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length))
        throw new Error("JSON arrays cannot contain extra properties");
      validate(descriptor.value, depth + 1);
    }
    seen.delete(item);
  }
  validate(value, 0);
  return JSON.parse(JSON.stringify(value)) as T;
}

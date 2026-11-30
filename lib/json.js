/**
 * Lossless JSON projection for tool replies.
 *
 * The host rejects a tool result it cannot round-trip through JSON
 * (`value is not lossless JSON`): an `undefined` property, a `NaN`, a `Date`,
 * a class instance, a function or a cycle all fail that check, even though the
 * write behind the reply succeeded. The value a handler returns is projected
 * once, at the point it leaves the plugin, so the reply describes the result
 * in the shape the host can carry. Stored records are not projected: they keep
 * the shape they were written with.
 */

/**
 * Deep-copy `value` onto plain JSON data.
 *
 * - `undefined`, functions and symbols become `null`: the key is kept so the
 *   reply keeps the same fields between calls, and `null` is the only value
 *   JSON can carry there.
 * - `NaN` and `±Infinity` become `null`; `BigInt` becomes its decimal string.
 *   JSON carries neither, so such a value changes type rather than failing
 *   the whole reply.
 * - `Date` becomes its ISO string; other class instances become plain objects.
 * - a repeated object is replaced by `"[Circular]"` instead of recursing.
 */
export function jsonSafe(value, seen = new WeakSet()) {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      return Number.isFinite(value) ? value : null
    case 'bigint':
      return value.toString()
    case 'object':
      break
    default:
      return null
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  let result
  if (Array.isArray(value)) {
    result = value.map(item => jsonSafe(item, seen))
  } else {
    result = {}
    for (const [key, item] of Object.entries(value)) result[key] = jsonSafe(item, seen)
  }
  seen.delete(value)
  return result
}

import { Cursor } from '@atc-web/atc-service-core/pagination';

/**
 * Opaque keyset cursors for every paged list. A cursor that does not decode, or has the wrong shape,
 * throws the core `CursorError`, which the error handler answers as `400 INVALID_CURSOR`.
 */
export class Cursors {
  /**
   * @template {Record<string, unknown>} T
   * @param {string|undefined} raw
   * @param {(p: Record<string, unknown>) => p is T} check
   * @returns {T|undefined}
   */
  static decode(raw, check) {
    return raw === undefined ? undefined : Cursor.decode(raw, check);
  }

  /** Row-id position (`{ id }`) of a newest-first list. @param {string|undefined} raw */
  static id(raw) {
    return Cursors.decode(raw, Cursors.isId)?.id;
  }

  /** Name position (`{ n }`) of a list sorted by a name or key. @param {string|undefined} raw */
  static name(raw) {
    return Cursors.decode(raw, Cursors.isName)?.n;
  }

  /** @param {Record<string, unknown>} p @returns {p is { id: number }} */
  static isId(p) {
    return Number.isSafeInteger(p.id) && Number(p.id) > 0;
  }

  /** @param {Record<string, unknown>} p @returns {p is { n: string }} */
  static isName(p) {
    return typeof p.n === 'string' && p.n.length > 0 && p.n.length <= 512;
  }

  /** @param {{ id: number }|undefined} last @returns {string|null} */
  static ofId(last) {
    return last ? Cursor.encode({ id: last.id }) : null;
  }

  /** @param {string|undefined} last @returns {string|null} */
  static ofName(last) {
    return last === undefined ? null : Cursor.encode({ n: last });
  }
}

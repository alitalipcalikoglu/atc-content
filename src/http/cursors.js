import { Cursor, CursorError } from '@atc-web/atc-service-core/pagination';
import { ContentError } from '../domain/errors.js';

/**
 * Opaque keyset cursors for the lists keyed by a row id or a composite key. A cursor that does not
 * decode, or has the wrong shape, is `400 INVALID_CURSOR`.
 */
export class Cursors {
  /**
   * @template {Record<string, unknown>} T
   * @param {string|undefined} raw
   * @param {(p: Record<string, unknown>) => p is T} check
   * @returns {T|undefined}
   */
  static decode(raw, check) {
    if (raw === undefined) return undefined;
    try {
      return Cursor.decode(raw, check);
    } catch (err) {
      if (err instanceof CursorError) throw new ContentError('INVALID_CURSOR', 'cursor is not valid; pass nextCursor from the previous page');
      throw err;
    }
  }

  /** Row-id position (`{ id }`) of a newest-first list. @param {string|undefined} raw */
  static id(raw) {
    return Cursors.decode(raw, Cursors.isId)?.id;
  }

  /** @param {Record<string, unknown>} p @returns {p is { id: number }} */
  static isId(p) {
    return Number.isSafeInteger(p.id) && Number(p.id) > 0;
  }

  /** @param {{ id: number }|undefined} last @returns {string|null} */
  static ofId(last) {
    return last ? Cursor.encode({ id: last.id }) : null;
  }
}

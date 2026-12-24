import type { Schema } from 'mongoose';

const QUERY_WRITES = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'replaceOne',
  'deleteOne',
  'deleteMany',
] as const;

/**
 * Refuses every update and delete on `schema`, as a query or on a document,
 * with `message`. New documents are still saved. Like the wallet ledger.
 */
export function appendOnly(schema: Schema, message: string): void {
  const reject = (): never => {
    throw new Error(message);
  };
  for (const op of QUERY_WRITES) {
    schema.pre(op, { document: false, query: true }, reject);
  }
  schema.pre('deleteOne', { document: true, query: false }, reject);
  schema.pre('save', function () {
    if (!this.isNew) reject();
  });
}

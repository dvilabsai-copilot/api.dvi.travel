/** An optional optimizer move could not be materialized; the transaction must roll back. */
export class SameCityOptimizerMoveRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SameCityOptimizerMoveRejectedError';
  }
}

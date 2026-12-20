export class NotFoundError extends Error {}

/** The request is valid but conflicts with the current state (409). */
export class ConflictError extends Error {}

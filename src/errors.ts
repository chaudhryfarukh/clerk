export class NotFoundError extends Error {}

/** The request is valid but conflicts with the current state (409). */
export class ConflictError extends Error {}

/** A value from the caller is malformed (400). */
export class InvalidInputError extends Error {}

/** The caller is known but not allowed to do this (403). */
export class ForbiddenError extends Error {}

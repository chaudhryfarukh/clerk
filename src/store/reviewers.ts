import { createHash, randomBytes } from "node:crypto";
import { ConflictError, InvalidInputError, NotFoundError } from "../errors.js";
import { newId } from "./business.js";
import type { Db } from "./db.js";

export const ROLES = ["reviewer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export interface Reviewer {
  id: string;
  name: string;
  role: Role;
  createdAt: string;
  disabledAt: string | null;
}

const NAME = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const TOKEN_PREFIX = "clerk_";

type Row = Record<string, unknown>;

function toReviewer(r: Row): Reviewer {
  return {
    id: r.id as string,
    name: r.name as string,
    role: r.role as Role,
    createdAt: r.created_at as string,
    disabledAt: r.disabled_at as string | null,
  };
}

function newToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

// Tokens are 256 random bits, so a fast hash is enough: there is nothing to brute-force
// that a slow KDF would protect. Lookup is by hash, which also means the comparison
// never touches the secret itself.
function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * People allowed to decide on held tool calls. Only a hash of each token is stored; the
 * token itself is shown once, when it is created or rotated.
 */
export class ReviewerStore {
  constructor(private readonly db: Db) {}

  create(name: string, role: Role): { reviewer: Reviewer; token: string } {
    if (!NAME.test(name)) {
      throw new InvalidInputError(
        "reviewer names are 2-64 letters, digits, dots, dashes or underscores",
      );
    }
    if (this.byName(name)) throw new ConflictError(`reviewer ${name} already exists`);
    const token = newToken();
    const id = newId("rvw");
    this.db
      .prepare(
        "INSERT INTO reviewers (id, name, role, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, name, role, hashToken(token), new Date().toISOString());
    return { reviewer: this.mustGet(id), token };
  }

  /** The active reviewer a bearer token belongs to, if any. */
  authenticate(token: string): Reviewer | undefined {
    if (!token.startsWith(TOKEN_PREFIX)) return undefined;
    const row = this.db
      .prepare("SELECT * FROM reviewers WHERE token_hash = ? AND disabled_at IS NULL")
      .get(hashToken(token)) as Row | undefined;
    return row && toReviewer(row);
  }

  get(id: string): Reviewer | undefined {
    const row = this.db.prepare("SELECT * FROM reviewers WHERE id = ?").get(id) as Row | undefined;
    return row && toReviewer(row);
  }

  byName(name: string): Reviewer | undefined {
    const row = this.db.prepare("SELECT * FROM reviewers WHERE name = ?").get(name) as
      Row | undefined;
    return row && toReviewer(row);
  }

  list(): Reviewer[] {
    return (this.db.prepare("SELECT * FROM reviewers ORDER BY name").all() as Row[]).map(
      toReviewer,
    );
  }

  /** Replaces a reviewer's token; the old one stops working at once. */
  rotate(name: string): string {
    const reviewer = this.active(name);
    const token = newToken();
    this.db
      .prepare("UPDATE reviewers SET token_hash = ? WHERE id = ?")
      .run(hashToken(token), reviewer.id);
    return token;
  }

  /** Reviewers are disabled, never deleted, so past approvals keep a name that resolves. */
  disable(name: string): Reviewer {
    const reviewer = this.active(name);
    this.db
      .prepare("UPDATE reviewers SET disabled_at = ? WHERE id = ?")
      .run(new Date().toISOString(), reviewer.id);
    return this.mustGet(reviewer.id);
  }

  private active(name: string): Reviewer {
    const reviewer = this.byName(name);
    if (!reviewer) throw new NotFoundError(`no reviewer named ${name}`);
    if (reviewer.disabledAt) throw new ConflictError(`reviewer ${name} is disabled`);
    return reviewer;
  }

  private mustGet(id: string): Reviewer {
    const reviewer = this.get(id);
    if (!reviewer) throw new Error(`reviewer ${id} not found`);
    return reviewer;
  }
}

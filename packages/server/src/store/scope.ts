import { normalizeRepoUrl, parseAddress, resolveRepoKey } from "@tower/shared";

export type SqlValue = string | number | null;

/** A condition and the values for its placeholders, in order. */
export interface SqlPart {
  sql: string;
  params: SqlValue[];
}

/** Identity every repo-scoped write carries, resolved through `resolveRepoKey`. */
export interface RepoScope {
  repo: string;
  /** Root commit sha — identical across clones and forks. */
  repoId?: string;
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId?: string;
}

/**
 * Which messages and tasks a caller naming a repo may see. Not every sender derives an
 * identity (0.12 `tower send`, the board's send box), so one repository's rows sit under
 * its resolved key and under the bare remote label. Matching only the resolved key hid
 * work from part of a team. Rows filed under another projectId or repoId stay hidden,
 * unless the caller has no identity and can only recognise a row by its label. Claims
 * are not read through this.
 */
export function repoFilter(scope: RepoScope): SqlPart {
  const key = resolveRepoKey(scope.repoId, scope.repo, scope.projectId);
  const label = normalizeRepoUrl(scope.repo);
  return scope.repoId?.trim() || scope.projectId?.trim()
    ? { sql: "repoKey IN (?, ?)", params: [key, label] }
    : { sql: "(repoKey IN (?, ?) OR norm_repo(repo) = ?)", params: [key, label, label] };
}

/**
 * Is this row meant for the agent? The same rule as `isAddressedTo`, as SQL: everyone, the
 * agent itself, its person, or a name it used before 0.13. Free-form ids match exactly.
 */
export function addressedTo(agentId: string, column = "toAgentId"): SqlPart {
  const address = parseAddress(agentId);
  return {
    sql: `(${column} = '*' OR ${column} = ? OR lower(${column}) IN (?, ?)
           OR ${column} IN (SELECT legacyId FROM sessions WHERE agentId = ?))`,
    params: [agentId, address && agentId.toLowerCase(), address && address.person, agentId],
  };
}

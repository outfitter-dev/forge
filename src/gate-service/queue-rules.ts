import { isRecord } from "../github-response.ts";

export type MainQueuePolicy =
  | { kind: "disabled" }
  | { kind: "enabled"; singleton: boolean };

interface RulesPage {
  body: unknown;
  link: string | null;
}

const linkedPage = (target: string, subject: string): number => {
  try {
    const values = new URL(target).searchParams.getAll("page");
    const [value] = values;
    const page = Number(value);
    if (
      values.length !== 1 ||
      value === undefined ||
      !/^[1-9]\d*$/u.test(value) ||
      !Number.isSafeInteger(page)
    ) {
      throw new Error("Invalid pagination page");
    }
    return page;
  } catch {
    throw new Error(`GitHub ${subject} pagination is unreadable`);
  }
};

const paginationRelations = (
  link: string,
  subject: string
): Map<string, number> => {
  if (link.length > 4096) {
    throw new Error(`GitHub ${subject} pagination is unreadable`);
  }
  const relations = new Map<string, number>();
  for (const part of link.split(",")) {
    const match =
      /^\s*<(?<target>[^<>]+)>\s*;\s*rel="(?<relation>next|prev|first|last)"\s*$/iu.exec(
        part
      );
    if (
      match?.groups?.relation === undefined ||
      match.groups.target === undefined
    ) {
      throw new Error(`GitHub ${subject} pagination is unreadable`);
    }
    const relation = match.groups.relation.toLowerCase();
    if (relations.has(relation)) {
      throw new Error(`GitHub ${subject} pagination is ambiguous`);
    }
    relations.set(relation, linkedPage(match.groups.target, subject));
  }
  return relations;
};

/**
 * Whether a 100-item REST list has another page. The `Link` relations must
 * agree with the page just read; anything else throws, because it cannot
 * prove the list ended.
 */
export const nextRestPage = (
  link: string | null,
  page: number,
  count: number,
  subject: string
): boolean => {
  if (link === null) {
    return count === 100;
  }
  const relations = paginationRelations(link, subject);
  const next = relations.get("next");
  const last = relations.get("last");
  if (
    (next !== undefined && next !== page + 1) ||
    (relations.has("prev") && relations.get("prev") !== page - 1) ||
    (relations.has("first") && relations.get("first") !== 1) ||
    (last !== undefined &&
      ((last > page && next === undefined) ||
        (last <= page && next !== undefined) ||
        (last < page && count !== 0)))
  ) {
    throw new Error(`GitHub ${subject} pagination is inconsistent`);
  }
  return next !== undefined || (count === 100 && last === undefined);
};

const parsePolicy = (rules: unknown[]): MainQueuePolicy => {
  if (
    !rules.every(
      (rule) =>
        isRecord(rule) &&
        typeof rule.type === "string" &&
        /^[a-z][a-z_]*$/u.test(rule.type)
    )
  ) {
    throw new Error("GitHub main branch rules are malformed");
  }
  const queues = rules.filter(
    (rule) => isRecord(rule) && rule.type === "merge_queue"
  );
  if (queues.length === 0) {
    return { kind: "disabled" };
  }
  if (queues.length !== 1) {
    throw new Error("GitHub main branch queue rule is ambiguous");
  }
  const [queue] = queues;
  const parameters = isRecord(queue) ? queue.parameters : null;
  if (
    !isRecord(parameters) ||
    ![parameters.max_entries_to_build, parameters.max_entries_to_merge].every(
      (value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
    )
  ) {
    throw new Error("GitHub main branch queue limits are malformed");
  }
  return {
    kind: "enabled",
    singleton:
      parameters.max_entries_to_build === 1 &&
      parameters.max_entries_to_merge === 1,
  };
};

/** Complete effective rules, including inherited rules, with bounded reads. */
export const readMainQueuePolicy = async (
  readPage: (page: number) => Promise<RulesPage>
): Promise<MainQueuePolicy> => {
  const rules: unknown[] = [];
  for (let page = 1; page <= 10; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Each page proves whether another read is required.
    const response = await readPage(page);
    if (!Array.isArray(response.body) || response.body.length > 100) {
      throw new Error("GitHub main branch rules are incomplete");
    }
    rules.push(...Array.from(response.body, (rule: unknown) => rule));
    if (
      !nextRestPage(
        response.link,
        page,
        response.body.length,
        "main branch rules"
      )
    ) {
      return parsePolicy(rules);
    }
  }
  throw new Error("GitHub main branch rules pagination exceeded its bound");
};

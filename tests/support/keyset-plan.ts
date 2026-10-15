// Deliberately limited to the single-relation UUID keyset probes in R1.
export interface KeysetPlanProof {
  relation: string;
  indexes: readonly string[];
  // Only catalog-verified partial-index predicates may supply implicit scope.
  indexPredicates?: Readonly<Record<string, string>>;
  scope: Readonly<Record<string, string>>;
  after?: string;
  limit: number;
  maxWork: number;
  expectedRows: number;
}

type Node = Record<string, unknown>;
function requireProof(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Invalid keyset plan: ${message}`);
}
function object(value: unknown): Node {
  requireProof(value !== null && typeof value === "object" && !Array.isArray(value), "missing node");
  return value as Node;
}
function count(node: Node, key: string, optional = false): number {
  const value = node[key];
  if (optional && value === undefined) return 0;
  requireProof(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, key);
  return value;
}
function children(node: Node): Node[] {
  if (node.Plans === undefined) return [];
  requireProof(Array.isArray(node.Plans), "Plans");
  return node.Plans.map(object);
}

// Parse only PostgreSQL's simple AND-connected equality/range conditions.
// Never search aliases, output, or arbitrary serialized text for evidence.
function conditions(value: unknown, relation: string): Map<string, string> {
  if (value === undefined) return new Map();
  requireProof(typeof value === "string", "condition text");
  const result = new Map<string, string>();
  for (const term of value.replace(/[()]/gu, "").split(/\s+AND\s+/u)) {
    const match = /^(?:(\w+)\.)?(\w+) (=|>) '([\w-]+)'::(uuid|text)$/u.exec(term.trim());
    requireProof(match, `unsupported condition ${term}`);
    const [, qualifier, column, operator, literal, cast] = match;
    requireProof(qualifier === undefined || qualifier === relation, "condition relation");
    requireProof(column && operator && literal && !result.has(column), "duplicate condition");
    requireProof(cast === (column === "state" ? "text" : "uuid"), "condition type");
    result.set(column, `${operator} ${literal}`);
  }
  return result;
}

export function validateKeysetPlan(explain: unknown, proof: KeysetPlanProof): void {
  requireProof(Array.isArray(explain) && explain.length === 1, "EXPLAIN envelope");
  const root = object(object(explain[0]).Plan);
  requireProof(root["Node Type"] === "Limit", "outer Limit");
  requireProof(count(root, "Actual Rows") === proof.expectedRows && proof.expectedRows <= proof.limit, "page rows");
  const wanted = new Map(Object.entries(proof.scope).map(([key, value]) => [key, `= ${value}`]));
  if (proof.after !== undefined) wanted.set("id", `> ${proof.after}`);
  const checkConditions = (parts: unknown[], required: readonly string[]) => {
    const found = new Map<string, string>();
    for (const part of parts) for (const [key, value] of conditions(part, proof.relation)) {
      requireProof(wanted.get(key) === value, `incompatible ${key}`);
      found.set(key, value);
    }
    for (const key of required) requireProof(found.get(key) === wanted.get(key) && found.has(key), `missing ${key}`);
  };
  const rangeKeys = proof.after === undefined ? ["tenant_id"] : ["tenant_id", "id"];
  const predicate = (node: Node): string | undefined => typeof node["Index Name"] === "string"
    ? proof.indexPredicates?.[node["Index Name"]] : undefined;
  const walk = (node: Node, sorted = false, heap?: Node): void => {
    const type = node["Node Type"];
    requireProof(count(node, "Actual Loops") === 1, "single execution");
    const work = count(node, "Actual Rows") + count(node, "Rows Removed by Filter", node.Filter === undefined)
      + count(node, "Rows Removed by Index Recheck", node["Recheck Cond"] === undefined);
    requireProof(work <= proof.maxWork, "scan/filter work bound");
    requireProof(count(node, "Heap Fetches", type !== "Index Only Scan") <= proof.maxWork, "heap work bound");
    requireProof(count(node, "Shared Hit Blocks") + count(node, "Shared Read Blocks") <= proof.maxWork * 4, "buffer work bound");
    requireProof(count(node, "Temp Read Blocks") === 0 && count(node, "Temp Written Blocks") === 0, "temporary work");
    const next = children(node);
    for (const child of next) requireProof(child["Parent Relationship"] === "Outer", "unrelated plan relationship");
    if (type === "Limit" || type === "Sort" || type === "Materialize") {
      requireProof(node.Filter === undefined && node["Index Cond"] === undefined
        && node["Recheck Cond"] === undefined, "conditions on wrapper");
      requireProof(next.length === 1 && heap === undefined, "unrelated branch");
      if (type === "Limit") requireProof(node === root, "nested Limit");
      if (type === "Sort") {
        requireProof(JSON.stringify(node["Sort Key"]) === '["id"]'
          || JSON.stringify(node["Sort Key"]) === JSON.stringify([`${proof.relation}.id`]), "sort order");
        requireProof(node["Sort Space Type"] === "Memory" && count(node, "Sort Space Used") <= 128, "sort space");
      }
      walk(object(next[0]), sorted || type === "Sort");
      return;
    }
    if (type === "Bitmap Heap Scan") {
      requireProof(sorted, "bitmap requires ordering");
      requireProof(node["Schema"] === "bm" && node["Relation Name"] === proof.relation, "heap relation");
      requireProof(next.length === 1 && next[0]?.["Node Type"] === "Bitmap Index Scan", "bitmap branch");
      requireProof(count(node, "Lossy Heap Blocks") === 0, "lossy bitmap");
      checkConditions([node["Recheck Cond"], node.Filter, predicate(object(next[0]))], [...wanted.keys()]);
      walk(object(next[0]), sorted, node);
      return;
    }
    requireProof(type === "Index Scan" || type === "Index Only Scan" || (type === "Bitmap Index Scan" && heap), "scan type");
    requireProof(next.length === 0 && typeof node["Index Name"] === "string" && proof.indexes.includes(node["Index Name"]), "exact index");
    checkConditions([node["Index Cond"]], rangeKeys);
    if (!heap) {
      requireProof(node["Schema"] === "bm" && node["Relation Name"] === proof.relation, "scan relation");
      requireProof(node["Scan Direction"] === "Forward", "scan direction");
      checkConditions([node["Index Cond"], node.Filter, predicate(node)], [...wanted.keys()]);
    }
  };
  walk(root);
}

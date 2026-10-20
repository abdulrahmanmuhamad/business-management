import { describe, expect, it } from "vitest";
import { validateKeysetPlan, type KeysetPlanProof } from "../support/keyset-plan";

type Node = Record<string, unknown> & { Plans?: Node[] };
const tenant = "11111111-1111-1111-1111-111111111111";
const location = "22222222-2222-2222-2222-222222222222";
const after = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
const assignmentUniqueIndex = "employee_location_assignments_tenant_location_id_key";
const names = ["employee_location_assignments_location_keyset_idx", "employee_location_location_id_bridge_idx", "employee_location_assignments_pkey", assignmentUniqueIndex];
const proof: KeysetPlanProof = { relation: "employee_location_assignments", indexes: names,
  scope: { tenant_id: tenant, location_id: location }, after, limit: 100, expectedRows: 100, maxWork: 200 };
const range = `((tenant_id = '${tenant}'::uuid) AND (id > '${after}'::uuid))`;
const scope = `(location_id = '${location}'::uuid)`;
const shiftIndex = "shift_assignments_tenant_id_location_id_id_key";
const schedule = "33333333-3333-3333-3333-333333333333";
const shiftProof: KeysetPlanProof = { ...proof, relation: "shift_assignments", indexes: [shiftIndex],
  scope: { ...proof.scope, schedule_version_id: schedule, state: "published" } };
function node(type: string, extra: Node = {}): Node {
  return { "Node Type": type, "Actual Rows": 100, "Actual Loops": 1, "Shared Hit Blocks": 100,
    "Shared Read Blocks": 0, "Temp Read Blocks": 0, "Temp Written Blocks": 0,
    "Parent Relationship": "Outer", ...extra };
}
function fixture(bitmap = false) {
  const scan = node(bitmap ? "Bitmap Index Scan" : "Index Scan", {
    "Schema": "bm", "Relation Name": proof.relation, "Index Name": names[2],
    "Scan Direction": "Forward", "Index Cond": range, ...(bitmap ? {} : { Filter: scope, "Rows Removed by Filter": 0 }) });
  const heap = node("Bitmap Heap Scan", { "Schema": "bm", "Relation Name": proof.relation,
    "Recheck Cond": range, Filter: scope, "Rows Removed by Filter": 0,
    "Rows Removed by Index Recheck": 0, "Lossy Heap Blocks": 0, Plans: [scan] });
  const sort = node("Sort", { "Sort Key": ["id"], "Sort Space Type": "Memory", "Sort Space Used": 25, Plans: [heap] });
  const root = node("Limit", { Plans: [bitmap ? sort : scan] });
  return { scan, heap, sort, root, plan: [{ Plan: root }] };
}
function shiftFixture(bitmap = false) {
  const f = fixture(bitmap);
  f.scan["Relation Name"] = shiftProof.relation;
  f.scan["Index Name"] = shiftIndex;
  f.heap["Relation Name"] = shiftProof.relation;
  const filter = `${scope} AND (schedule_version_id = '${schedule}'::uuid) AND (state = 'published'::text)`;
  if (bitmap) f.heap.Filter = filter;
  else f.scan.Filter = filter;
  return f;
}

describe("R1 structured keyset plan proof", () => {
  for (const later of [false, true]) {
    it(`accepts the exact assignment unique index with complete ordered scope, later=${later}`, () => {
      const f = fixture();
      f.scan["Node Type"] = "Index Only Scan";
      f.scan["Index Name"] = assignmentUniqueIndex;
      f.scan["Heap Fetches"] = 0;
      f.scan["Index Cond"] = later ? `${range} AND ${scope}` : `(tenant_id = '${tenant}'::uuid) AND ${scope}`;
      delete f.scan.Filter; delete f.scan["Rows Removed by Filter"];
      const { after: unused, ...first } = proof; expect(unused).toBe(after);
      validateKeysetPlan(f.plan, later ? proof : first);
    });
  }
  for (const name of [`${assignmentUniqueIndex}_decoy`, `decoy_${assignmentUniqueIndex}`]) {
    it(`rejects assignment unique index lookalike ${name}`, () => {
      const f = fixture(); f.scan["Index Name"] = name;
      expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/exact index/u);
    });
  }
  for (const field of ["Shared Hit Blocks", "Shared Read Blocks", "Temp Read Blocks", "Temp Written Blocks"]) {
    it(`rejects missing required ${field} on the assignment unique index`, () => {
      const f = fixture(); f.scan["Index Name"] = assignmentUniqueIndex;
      Reflect.deleteProperty(f.scan, field);
      expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/Invalid keyset plan/u);
    });
  }
  for (const bitmap of [false, true]) for (const later of [false, true]) {
    it(`accepts exact shift unique constraint with explicit scope, bitmap=${bitmap}, later=${later}`, () => {
      const f = shiftFixture(bitmap);
      if (later) validateKeysetPlan(f.plan, shiftProof);
      else {
        f.scan["Index Cond"] = `(tenant_id = '${tenant}'::uuid)`;
        if (bitmap) f.heap["Recheck Cond"] = f.scan["Index Cond"];
        const { after: unused, ...first } = shiftProof; expect(unused).toBe(after);
        validateKeysetPlan(f.plan, first);
      }
    });
  }
  for (const field of ["schedule_version_id", "state"]) for (const wrong of [false, true]) {
    it(`rejects shift unique constraint with ${wrong ? "wrong" : "missing"} ${field}`, () => {
      const f = shiftFixture();
      f.scan.Filter = field === "state"
        ? `${scope} AND (schedule_version_id = '${schedule}'::uuid)${wrong ? " AND (state = 'draft'::text)" : ""}`
        : `${scope} AND (state = 'published'::text)${wrong ? ` AND (schedule_version_id = '${tenant}'::uuid)` : ""}`;
      expect(() => validateKeysetPlan(f.plan, shiftProof)).toThrow(/Invalid keyset plan/u);
    });
  }
  for (const name of [`${shiftIndex}_decoy`, `decoy_${shiftIndex}`, "unverified_key"]) {
    it(`rejects unverified shift index ${name}`, () => {
      const f = shiftFixture(); f.scan["Index Name"] = name;
      expect(() => validateKeysetPlan(f.plan, shiftProof)).toThrow(/exact index/u);
    });
  }
  for (const name of names) for (const bitmap of [false, true]) {
    it(`accepts bounded ${bitmap ? "bitmap and sort" : "ordered"} scan using exact ${name}`, () => {
      const f = fixture(bitmap); f.scan["Index Name"] = name;
      validateKeysetPlan(f.plan, proof);
    });
  }
  it("accepts first-page index-only traversal with no continuation", () => {
    const f = fixture(); f.scan["Node Type"] = "Index Only Scan";
    f.scan["Heap Fetches"] = 0;
    f.scan["Index Cond"] = `(tenant_id = '${tenant}'::uuid)`;
    const { after: unused, ...first } = proof; expect(unused).toBe(after);
    validateKeysetPlan(f.plan, first);
  });
  for (const value of [0, 100, 200]) {
    it(`accepts explicit index-only Heap Fetches ${value} within the existing bound`, () => {
      const f = fixture(); f.scan["Node Type"] = "Index Only Scan";
      f.scan["Heap Fetches"] = value;
      validateKeysetPlan(f.plan, proof);
    });
  }
  it("rejects index-only Heap Fetches 2000 under the existing bound", () => {
    const f = fixture(); f.scan["Node Type"] = "Index Only Scan";
    f.scan["Heap Fetches"] = 2000;
    expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/heap work bound/u);
  });
  it("rejects an omitted index-only Heap Fetches counter", () => {
    const f = fixture(); f.scan["Node Type"] = "Index Only Scan";
    expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/Heap Fetches/u);
  });
  for (const value of [null, "0", -1, NaN, Infinity, -Infinity, undefined, true, {}, 0.5]) {
    it(`rejects invalid index-only Heap Fetches ${String(value)}`, () => {
      const f = fixture(); f.scan["Node Type"] = "Index Only Scan";
      f.scan["Heap Fetches"] = value;
      expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/Heap Fetches/u);
    });
  }
  it("accepts an ordinary Index Scan without Heap Fetches", () => {
    const f = fixture();
    expect(f.scan["Node Type"]).toBe("Index Scan");
    expect(f.scan).not.toHaveProperty("Heap Fetches");
    validateKeysetPlan(f.plan, proof);
  });
  it("uses a verified partial predicate only on the selected index", () => {
    const f = fixture();
    const scoped = { ...proof, scope: { ...proof.scope, state: "published" },
      indexPredicates: { [names[0] ?? ""]: "(state = 'published'::text)" } };
    expect(() => validateKeysetPlan(f.plan, scoped)).toThrow(/missing state/u);
    f.scan["Index Name"] = names[0];
    validateKeysetPlan(f.plan, scoped);
    expect(() => validateKeysetPlan(f.plan, { ...scoped,
      indexPredicates: { [names[0] ?? ""]: "(state = 'draft'::text)" } })).toThrow(/incompatible state/u);
  });
  const bad: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["suffixed index", f => { f.scan["Index Name"] = names[0] + "_decoy"; }],
    ["prefixed index", f => { f.scan["Index Name"] = "decoy_" + names[0]; }],
    ["alias only", f => { delete f.scan["Index Name"]; f.scan.Alias = names[0]; }],
    ["output only", f => { delete f.scan["Index Name"]; f.scan.Output = names; }],
    ["other text only", f => { delete f.scan["Index Name"]; f.scan.Description = names[0]; }],
    ["sequential scan disguise", f => { f.scan["Node Type"] = "Seq Scan"; f.scan.Alias = names[0]; }],
    ["unrelated branch", f => { f.root.Plans = [node("Seq Scan"), f.scan]; }],
    ["initplan only", f => { f.scan["Parent Relationship"] = "InitPlan"; }],
    ["wrong relation", f => { f.scan["Relation Name"] = "unrelated"; }],
    ["wrong schema", f => { f.scan.Schema = "decoy"; }],
    ["missing keyset", f => { f.scan["Index Cond"] = `(tenant_id = '${tenant}'::uuid)`; }],
    ["keyset only in output", f => { f.scan.Output = [range]; f.scan["Index Cond"] = `(tenant_id = '${tenant}'::uuid)`; }],
    ["wrong keyset operator", f => { f.scan["Index Cond"] = range.replace(" > ", " = "); }],
    ["wrong boundary", f => { f.scan["Index Cond"] = range.replace(after, tenant); }],
    ["scope omitted", f => { delete f.scan.Filter; }],
    ["scope wrong", f => { f.scan.Filter = scope.replace(location, tenant); }],
    ["tenant wrong", f => { f.scan["Index Cond"] = range.replace(tenant, location); }],
    ["range only in filter", f => { f.scan.Filter = range + " AND " + scope; delete f.scan["Index Cond"]; }],
    ["OR condition", f => { f.scan["Index Cond"] = range.replace("AND", "OR"); }],
    ["foreign qualifier", f => { f.scan["Index Cond"] = range.replace("tenant_id", "decoy.tenant_id"); }],
    ["excess scan", f => { f.scan["Actual Rows"] = 2000; }],
    ["excess filter", f => { f.scan["Rows Removed by Filter"] = 1900; }],
    ["excess loops", f => { f.scan["Actual Loops"] = 20; }],
    ["excess buffers", f => { f.scan["Shared Hit Blocks"] = 2000; }],
    ["excess heap fetches", f => { f.scan["Heap Fetches"] = 2000; }],
    ["temp spill", f => { f.scan["Temp Written Blocks"] = 1; }],
    ["backward order", f => { f.scan["Scan Direction"] = "Backward"; }],
    ["nested hidden branch", f => { f.scan.Plans = [node("Seq Scan")]; }],
    ["missing actual rows", f => { delete f.scan["Actual Rows"]; }],
    ["missing actual loops", f => { delete f.scan["Actual Loops"]; }],
    ["missing filter count", f => { delete f.scan["Rows Removed by Filter"]; }],
    ["string metric", f => { f.scan["Actual Rows"] = "100"; }],
    ["NaN metric", f => { f.scan["Actual Rows"] = NaN; }],
    ["negative metric", f => { f.scan["Actual Rows"] = -1; }],
    ["invalid Plans", f => { f.root.Plans = null as unknown as Node[]; }]
  ];
  for (const [label, mutate] of bad) it(`rejects ${label}`, () => {
    const f = fixture(); mutate(f); expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/Invalid keyset plan/u);
  });
  for (const [label, mutate] of bad) it(`rejects shift unique constraint ${label}`, () => {
    const f = shiftFixture(); mutate(f);
    expect(() => validateKeysetPlan(f.plan, shiftProof)).toThrow(/Invalid keyset plan/u);
  });
  const bitmapBad: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["full-history sort input", f => { f.heap["Actual Rows"] = 2000; f.scan["Actual Rows"] = 2000; }],
    ["bitmap index work hidden by filter", f => { f.scan["Actual Rows"] = 2000; }],
    ["bitmap heap recheck work", f => { f.heap["Rows Removed by Index Recheck"] = 1900; }],
    ["bitmap missing scope", f => { delete f.heap.Filter; }],
    ["bitmap missing keyset", f => { f.scan["Index Cond"] = `(tenant_id = '${tenant}'::uuid)`; }],
    ["bitmap wrong heap", f => { f.heap["Relation Name"] = "decoy"; }],
    ["lossy bitmap", f => { f.heap["Lossy Heap Blocks"] = 1; }],
    ["unordered bitmap", f => { f.root.Plans = [f.heap]; }],
    ["wrong sort key", f => { f.sort["Sort Key"] = ["tenant_id"]; }],
    ["excess sort memory", f => { f.sort["Sort Space Used"] = 1024; }],
    ["disk sort", f => { f.sort["Sort Space Type"] = "Disk"; }]
  ];
  for (const [label, mutate] of bitmapBad) it(`rejects ${label}`, () => {
    const f = fixture(true); mutate(f); expect(() => validateKeysetPlan(f.plan, proof)).toThrow(/Invalid keyset plan/u);
  });
  for (const [label, mutate] of bitmapBad) it(`rejects shift unique constraint ${label}`, () => {
    const f = shiftFixture(true); mutate(f);
    expect(() => validateKeysetPlan(f.plan, shiftProof)).toThrow(/Invalid keyset plan/u);
  });
  for (const invalid of [null, {}, [], [{ }], [{ Plan: null }], [{ Plan: {} }]]) {
    it(`rejects malformed envelope ${JSON.stringify(invalid)}`, () => {
      expect(() => validateKeysetPlan(invalid, proof)).toThrow(/Invalid keyset plan/u);
    });
  }
});

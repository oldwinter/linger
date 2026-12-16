import assert from "node:assert/strict";
import { test } from "node:test";

import {
  collectCalledGoHelperBodies,
  collectGoDirectAliases,
  collectTsDestructuredMemberAliases,
  hasRealNonNullFilterCall,
  isAlwaysFalseExpr,
  isAlwaysTrueExpr,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";

test("Guards 46-52 fold arithmetic with precedence, comparisons and boolean grouping", () => {
  for (const expr of [
    "1+1 == 3",
    "2 * 3 == 7",
    "1+1 === 3",
    "4-2 != 2",
    "(1+1) == 3",
    "(1 + 2 * 3 == 7) == false",
    "guard && (1 + 1 == 3)",
    "!(2 * (3 - 1) === 4)",
  ]) {
    assert.ok(isAlwaysFalseExpr(expr), expr);
    for (const condition of [expr, "(" + expr + ")"]) {
      const code = "if " + condition + " { dead() } else { live() }";
      const live = stripDeadFalseBranches(code);
      assert.doesNotMatch(live, /dead/, code);
      assert.match(live, /live/, code);
    }
  }
  for (const expr of ["x + 1 == 3", "2 / 0 == 0", "enabled || 1 + 1 == 3"]) {
    assert.equal(isAlwaysFalseExpr(expr), false, expr);
    assert.equal(isAlwaysTrueExpr(expr), false, expr);
  }
});

function verified(predicate, scope = "") {
  const call = "rows.filter(" + predicate + ")";
  return hasRealNonNullFilterCall(call, call.indexOf("("), scope);
}

test("Guards 49 and 51 require a resolved predicate on every live alternative", () => {
  for (const [predicate, scope] of [
    ["isAny", "const isAny = () => true;"],
    ["isNotNull", "import { isNotNull } from './unknown';"],
    ["s => isRecord(s)"],
    ["s => s !== null || s === null"],
    ["s => true || s !== null"],
    ["s => (s !== null || allowAll) && active"],
    ["s => !Boolean(s)"],
    ["s => s !== null || other(s)"],
    [
      "keep",
      "function keep(s) { if (!s && enabled) return false; return true; }",
    ],
    ["keep", "const keep = s => keep(s);"],
    [
      "keep",
      "const keep = (s) => { if (1+1 === 3) return Boolean(s); return true; };",
    ],
  ])
    assert.equal(verified(predicate, scope), false, scope ?? predicate);
  for (const [predicate, scope] of [
    ["Boolean"],
    ["s => Boolean(s && s.domain)"],
    ["s => s != null && typeof s === 'object'"],
    ["s => s !== null || (1+1 === 3)"],
    ["keep", "const keep = (s: Site | null) => { return s !== null; };"],
    ["keep", "function keep(s) { if (!s) return false; return true; }"],
    ["keep", "const check = s => Boolean(s); const keep = s => check(s);"],
    ["keep", "const keep = function(s) { return Boolean(s); };"],
  ])
    assert.equal(verified(predicate, scope), true, scope ?? predicate);
});

test("Guards 46-52 follow live helper calls and typed member aliases", () => {
  const go = [
    "func outer() bool { return inner() }",
    "func inner() bool { return outer() }",
    "func unused() bool { return true }",
  ].join("\n");
  assert.deepEqual(
    collectCalledGoHelperBodies(
      go,
      'log("unused()"); if 1+1 == 3 { unused() }; outer()',
    ).map((h) => h.name),
    ["outer", "inner"],
  );
  assert.ok(collectGoDirectAliases("copy := (*op)", ["op"]).has("copy"));
  const ts = "const { config, personal_rules: rows }: Overview = overview;";
  for (const [field, alias] of [
    ["config", "config"],
    ["personal_rules", "rows"],
  ]) {
    assert.ok(
      collectTsDestructuredMemberAliases(ts, ["overview"], field).has(alias),
    );
  }
});

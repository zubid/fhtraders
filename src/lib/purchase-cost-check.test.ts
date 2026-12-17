import { test } from "node:test";
import assert from "node:assert/strict";
import { purchaseCostOutliers } from "./purchase-cost-check.ts";
const line = { product_id: "flour-kg", name: "Sample flour", unit: "kg", unit_price: 5000 };
const p = [{ id: "flour-kg", avg_cost: 100 }];
test("bag price on kilogram SKU is flagged", () => assert.equal(purchaseCostOutliers([line], p).length, 1));
test("normal price and zero historical cost do not prompt", () => {
  assert.equal(purchaseCostOutliers([{ ...line, unit_price: 110 }], p).length, 0);
  assert.equal(purchaseCostOutliers([line], [{ id: "flour-kg", avg_cost: 0 }]).length, 0);
});
test("unchanged historical line is not flagged", () => assert.equal(purchaseCostOutliers([line],p,[line]).length,0));
test("inverse unit error is flagged", () => assert.equal(purchaseCostOutliers([{...line,unit_price:20}],p).length,1));

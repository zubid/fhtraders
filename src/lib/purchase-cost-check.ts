// Flag order-of-magnitude entry mistakes without blocking legitimate cost changes.
export function purchaseCostOutliers(
  lines: readonly { product_id: string; name: string; unit: string; unit_price: number }[],
  products: readonly { id: string; avg_cost?: number | string | null }[],
  original: readonly { product_id: string; unit_price: number }[] = [],
) {
  const costs = new Map(products.map(p => [p.id, Number(p.avg_cost)]));
  const before = new Map(original.map(p => [p.product_id, Number(p.unit_price)]));
  return lines.flatMap(line => {
    const price = Number(line.unit_price);
    if (before.get(line.product_id) === price) return [];
    const average = costs.get(line.product_id);
    if (average === undefined || !Number.isFinite(average) || average <= 0 || !Number.isFinite(price) || price <= 0) return [];
    return price >= average * 4 || price <= average / 4 ? [{ ...line, average }] : [];
  });
}
export function confirmPurchaseCostOutliers(outliers: ReturnType<typeof purchaseCostOutliers>) {
  if (!outliers.length) return true;
  const names = outliers.slice(0, 8).map(l =>
    `${l.name} (${l.unit}): PKR ${l.unit_price.toFixed(2)} vs current average PKR ${l.average.toFixed(2)}`
  ).join("\n");
  const rest = outliers.length > 8 ? `\n…and ${outliers.length - 8} more.` : "";
  return window.confirm(`Check the purchase unit and price before saving. These entered prices differ by at least 4× from the current average cost:\n\n${names}${rest}\n\nSave these prices only if the units and amounts are correct.`);
}

const denyAll = { read: false, insert: false, update: false, delete: false } as const;

// @lat: [[authorization#Native data access]]
// Compose into the complete app's schema.definePermissions; backend access stays trusted.
export const billingPermissions = {
  synza_customers: denyAll,
  synza_features: denyAll,
  synza_products: denyAll,
  synza_product_features: denyAll,
  synza_subscriptions: denyAll,
  synza_entitlements: denyAll,
  synza_report_receipts: denyAll,
  synza_purchases: denyAll,
};

const denyAll = { read: false, insert: false, update: false, delete: false } as const;

// @lat: [[authorization#Native data access]]
// Compose into the complete app's schema.definePermissions; backend access stays trusted.
export const stripePermissions = {
  synza_stripe_customer: denyAll,
  synza_stripe_subscription: denyAll,
  synza_stripe_invoice: denyAll,
  synza_stripe_payment_method: denyAll,
  synza_stripe_webhook_event: denyAll,
  synza_stripe_product: denyAll,
};

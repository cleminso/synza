const denyAll = { read: false, insert: false, update: false, delete: false } as const;

export const stripePermissions = {
  synza_stripe_customer: denyAll,
  synza_stripe_subscription: denyAll,
  synza_stripe_purchase: denyAll,
  synza_stripe_plan: denyAll,
  synza_stripe_invoice: denyAll,
  synza_stripe_payment_method: denyAll,
  synza_stripe_webhook_event: denyAll,
};

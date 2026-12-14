const denyAll = { read: false, insert: false, update: false, delete: false } as const;

export const billingPermissions = {
  synza_customer: denyAll,
  synza_feature: denyAll,
  synza_plan_version: denyAll,
  synza_plan_feature: denyAll,
  synza_subscription: denyAll,
  synza_purchase: denyAll,
  synza_entitlement: denyAll,
  synza_activity_log: denyAll,
};

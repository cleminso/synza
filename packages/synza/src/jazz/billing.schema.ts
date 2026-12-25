import { schema as s } from "jazz-tools";

export const billingTables = {
  /** Customer identities and host-supplied profiles. */
  synza_customer: s
    .table(
      {
        /** Host's string identifier; not the row UUID. */
        customerId: s.string(),
        email: s.string().optional(),
        name: s.string().optional(),
        metadata: s.json().optional(),
      },
      { subscriptions: s.reverse("synza_subscription", "customer") },
    )
    .indexOnly(["customerId"]),

  /** Defines reusable Features. */
  synza_feature: s
    .table({
      /** Declared string identifier, e.g. "messages"; not the row UUID. */
      featureId: s.string(),
      kind: s.enum("boolean", "metered"),
      /** Unit of metered consumption. */
      unit: s.string().optional(),
    })
    .indexOnly(["featureId"]),

  /** Retains Plan versions and their commercial terms. */
  synza_plan_version: s
    .table({
      /** Declared string identifier, shared across versions; not the row UUID. */
      planId: s.string(),
      version: s.bigint(),
      /** Identifies normalized commercial terms within this Plan. */
      commercialHash: s.string(),
      /** Display name; changes do not create a version. */
      name: s.string().optional(),
      /** Declared string identifier; absent for ungrouped Plans. */
      groupId: s.string().optional(),
      /**
       * Store normalized cents as decimal strings.
       * Recurring: `[{"amountCents":"1000","interval":"month","intervalCount":1}]`.
       * Use `month` or `year`. Store the count even when it defaults to 1.
       * One-time: `[{"amountCents":"1000","interval":"once"}]`.
       * Free versions omit both prices and priceCurrency.
       */
      prices: s.json().optional(),
      /** One shared currency for all price choices on this version. */
      priceCurrency: s.enum("usd", "eur").optional(),
    })
    .compositeIndex(["planId", "version"])
    .compositeIndex(["planId", "commercialHash"]),

  /** Defines Feature inclusions for each Plan version. */
  synza_plan_feature: s
    .table(
      {
        /** Native Feature row ID. */
        synzaFeatureId: s.uuid(),
        /** Native Plan version row ID. */
        planVersionId: s.uuid(),
        /** Granted units, replenished only for recurring allowances; not the remaining balance. */
        limit: s.bigint().optional(),
        /** Independent of the charge interval; absent for one-time and Boolean inclusions. */
        resetInterval: s.enum("day", "week", "month", "year").optional(),
      },
      {
        planVersion: s.rel("synza_plan_version", "planVersionId"),
        feature: s.rel("synza_feature", "synzaFeatureId"),
      },
    )
    .indexOnly(["planVersionId"]),

  /** Exact-version selections that become assignments at accepted activation. */
  synza_subscription: s
    .table(
      {
        /** Native `synza_customer.id`. */
        synzaCustomerId: s.uuid(),

        planVersionId: s.uuid(),
        /** Selected recurring choice on this exact version; Free selections omit both fields. */
        billingInterval: s.enum("month", "year").optional(),
        billingIntervalCount: s.int().optional(),
        /** Pending and scheduled selections grant no access or allocations. */
        phase: s.enum("pending", "scheduled", "accepted", "closed"),
        sourceAssignmentId: s.uuid().optional(),
        timing: s.enum("immediate", "periodEnd").optional(),
        /** Future boundary captured during scheduling preparation. */
        boundaryAt: s.timestamp().optional(),
        /**
         * Set only with accepted activation.
         * @remarks The native row ID is the stable activation identity for once-only allowance effects.
         */
        activatedAt: s.timestamp().optional(),
        /**
         * Core's accepted eligibility decision, not a provider status.
         * @remarks Access also requires activation, a present Customer, and no effective cutoff or end.
         */
        eligibility: s.enum("eligible", "ineligible").optional(),
        /** Accepted End or replacement cutoff; not an invoice-period expiry. */
        accessEndsAt: s.timestamp().optional(),
        /** Terminal local ending; temporary ineligibility does not set it. */
        endedAt: s.timestamp().optional(),
      },
      {
        customer: s.rel("synza_customer", "synzaCustomerId"),
        planVersion: s.rel("synza_plan_version", "planVersionId"),
        sourceAssignment: s.rel("synza_subscription", "sourceAssignmentId"),
        allocations: s.reverse("synza_entitlement", "subscription"),
      },
    )
    .indexOnly(["synzaCustomerId", "planVersionId", "sourceAssignmentId"])
    .compositeIndex(["synzaCustomerId", "phase"]),

  /** One-time purchases of a Plan version. */
  synza_purchase: s
    .table({
      /** Native `synza_customer.id`. */
      synzaCustomerId: s.uuid(),
      requestId: s.string().optional(),
      quantity: s.bigint(),
      interaction: s.enum("interactive", "hosted", "unattended"),
      route: s.enum("direct", "hosted", "unavailable"),
      planVersionId: s.uuid(),
      acceptedAt: s.timestamp().optional(),
    })
    .compositeIndex(["synzaCustomerId", "acceptedAt"])
    .compositeIndex(["synzaCustomerId", "requestId"]),

  /**
   * Feature allocations from one subscription assignment or purchase.
   * @remarks Exactly one origin is present. Only recurring allocations have a reset boundary.
   */
  synza_entitlement: s
    .table(
      {
        /** Native `synza_customer.id`. */
        synzaCustomerId: s.uuid(),
        /** Native `synza_subscription.id`. */
        subscriptionId: s.uuid().optional(),
        /** Native `synza_purchase.id`. */
        purchaseId: s.uuid().optional(),
        /** Native `synza_feature.id`. */
        synzaFeatureId: s.uuid(),
        /** Immutable granted units from the source inclusion. */
        limit: s.bigint().optional(),
        /** Remaining units in the stored allowance period, or the purchase balance. */
        balance: s.bigint().optional(),
        /** Accepted recurring interval. The assignment supplies the activation anchor. */
        resetInterval: s.enum("day", "week", "month", "year").optional(),
        /** Recurring period end; purchased units do not reset. */
        nextResetAt: s.timestamp().optional(),
      },
      {
        customer: s.rel("synza_customer", "synzaCustomerId"),
        subscription: s.rel("synza_subscription", "subscriptionId"),
        purchase: s.rel("synza_purchase", "purchaseId"),
        feature: s.rel("synza_feature", "synzaFeatureId"),
      },
    )
    .indexOnly(["synzaCustomerId", "subscriptionId", "purchaseId"])
    .compositeIndex(["synzaCustomerId", "synzaFeatureId"])
    .compositeIndex(["subscriptionId", "synzaFeatureId"])
    .compositeIndex(["purchaseId", "synzaFeatureId"]),

  /**
   * Selected activity retained after Customer deletion.
   * @remarks Original IDs require no live Customer relation.
   */
  synza_activity_log: s
    .table({
      /** Native `synza_customer.id`. */
      synzaCustomerId: s.uuid().optional(),
      /** Native `synza_subscription.id`. */
      subscriptionId: s.uuid().optional(),
      /** Native `synza_purchase.id`. */
      purchaseId: s.uuid().optional(),
      /** Native Plan version row ID. */
      planVersionId: s.uuid().optional(),
      kind: s.string(),
      /** Business-effective instant; absent if unknown. */
      effectiveAt: s.timestamp().optional(),
      /** Recording instant; not proof of billing success. */
      recordedAt: s.timestamp(),
      /** Historical details and correlations. */
      details: s.json({ type: "object" }),
    })
    .indexOnly(["synzaCustomerId", "subscriptionId"]),
};

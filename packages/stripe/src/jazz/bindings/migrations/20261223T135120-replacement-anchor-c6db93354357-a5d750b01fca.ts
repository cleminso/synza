import { schema as s, migration as m } from "jazz-tools";

export default m.defineMigration({
  migrate: {
    synza_stripe_subscription: {
      replacementAnchorAt: m.add.timestamp({ default: null }),
    },
  },
  fromHash: "c6db93354357",
  toHash: "a5d750b01fca",
  from: {
    synza_customer: s
      .table(
        {
          customerId: s.string(),
          email: s.string().optional(),
          name: s.string().optional(),
          metadata: s.json().optional(),
        },
        {
          subscriptions: s.reverse("synza_subscription", "customer"),
        },
      )
      .indexOnly(["customerId"]),
    synza_entitlement: s
      .table(
        {
          customerId: s.uuid(),
          subscriptionId: s.uuid().optional(),
          purchaseId: s.uuid().optional(),
          featureId: s.uuid(),
          limit: s.bigint().optional(),
          balance: s.bigint().optional(),
          resetInterval: s.enum("day", "week", "month", "year").optional(),
          nextResetAt: s.timestamp().optional(),
        },
        {
          customer: s.rel("synza_customer", "customerId"),
          subscription: s.rel("synza_subscription", "subscriptionId"),
          purchase: s.rel("synza_purchase", "purchaseId"),
          feature: s.rel("synza_feature", "featureId"),
        },
      )
      .indexOnly(["customerId", "subscriptionId", "purchaseId"])
      .compositeIndex(["customerId", "featureId"])
      .compositeIndex(["purchaseId", "featureId"])
      .compositeIndex(["subscriptionId", "featureId"]),
    synza_feature: s
      .table(
        {
          featureId: s.string(),
          kind: s.enum("boolean", "metered"),
          unit: s.string().optional(),
        },
        {},
      )
      .indexOnly(["featureId"]),
    synza_plan_version: s
      .table(
        {
          planId: s.string(),
          version: s.bigint(),
          commercialHash: s.string(),
          name: s.string().optional(),
          groupId: s.string().optional(),
          prices: s.json().optional(),
          priceCurrency: s.enum("usd", "eur").optional(),
        },
        {},
      )
      .compositeIndex(["planId", "commercialHash"])
      .compositeIndex(["planId", "version"]),
    synza_purchase: s
      .table(
        {
          customerId: s.uuid(),
          requestId: s.string().optional(),
          quantity: s.bigint(),
          interaction: s.enum("interactive", "hosted", "unattended"),
          route: s.enum("direct", "hosted", "unavailable"),
          planVersionId: s.uuid(),
          acceptedAt: s.timestamp().optional(),
        },
        {},
      )
      .compositeIndex(["customerId", "acceptedAt"])
      .compositeIndex(["customerId", "requestId"]),
    synza_stripe_customer: s
      .table(
        {
          customerId: s.uuid(),
          stripeCustomerId: s.string(),
          observedDefaultMethodId: s.string().optional(),
          preferenceObservedAt: s.timestamp().optional(),
        },
        {
          customer: s.rel("synza_customer", "customerId"),
        },
      )
      .indexOnly(["customerId", "stripeCustomerId"]),
    synza_stripe_subscription: s
      .table(
        {
          stripeCustomerMappingId: s.uuid(),
          paymentRoute: s.enum("direct", "checkout"),
          observationRevision: s.int().default(0),
          pendingMutation: s.string().optional(),
          stripeSubscriptionId: s.string().optional(),
          currentAssignmentId: s.uuid().optional(),
          replacementSubscriptionId: s.uuid().optional(),
          replacementInvoiceId: s.string().optional(),
          stripeSubscriptionItemId: s.string().optional(),
          stripeSubscriptionScheduleId: s.string().optional(),
          status: s
            .enum(
              "incomplete",
              "incomplete_expired",
              "trialing",
              "active",
              "past_due",
              "canceled",
              "unpaid",
              "paused",
            )
            .optional(),
          trialEndsAt: s.timestamp().optional(),
          currentPeriodStartAt: s.timestamp().optional(),
          currentPeriodEndAt: s.timestamp().optional(),
          endedAt: s.timestamp().optional(),
          stripeCheckoutSessionId: s.string().optional(),
          stripeInvoiceId: s.string().optional(),
        },
        {
          stripeCustomerMapping: s.rel("synza_stripe_customer", "stripeCustomerMappingId"),
          currentAssignment: s.rel("synza_subscription", "currentAssignmentId"),
          replacement: s.rel("synza_subscription", "replacementSubscriptionId"),
        },
      )
      .indexOnly([
        "stripeCustomerMappingId",
        "stripeSubscriptionId",
        "currentAssignmentId",
        "replacementSubscriptionId",
        "replacementInvoiceId",
        "stripeCheckoutSessionId",
        "stripeInvoiceId",
        "stripeSubscriptionScheduleId",
      ]),
    synza_subscription: s
      .table(
        {
          customerId: s.uuid(),
          planVersionId: s.uuid(),
          billingInterval: s.enum("month", "year").optional(),
          billingIntervalCount: s.int().optional(),
          phase: s.enum("pending", "scheduled", "accepted", "closed"),
          sourceAssignmentId: s.uuid().optional(),
          timing: s.enum("immediate", "periodEnd").optional(),
          boundaryAt: s.timestamp().optional(),
          activatedAt: s.timestamp().optional(),
          eligibility: s.enum("eligible", "ineligible").optional(),
          accessEndsAt: s.timestamp().optional(),
          endedAt: s.timestamp().optional(),
        },
        {
          customer: s.rel("synza_customer", "customerId"),
          planVersion: s.rel("synza_plan_version", "planVersionId"),
          sourceAssignment: s.rel("synza_subscription", "sourceAssignmentId"),
          allocations: s.reverse("synza_entitlement", "subscription"),
        },
      )
      .indexOnly(["customerId", "planVersionId", "sourceAssignmentId"])
      .compositeIndex(["customerId", "phase"]),
  },
  to: {
    synza_customer: s
      .table(
        {
          customerId: s.string(),
          email: s.string().optional(),
          name: s.string().optional(),
          metadata: s.json().optional(),
        },
        {
          subscriptions: s.reverse("synza_subscription", "customer"),
        },
      )
      .indexOnly(["customerId"]),
    synza_entitlement: s
      .table(
        {
          customerId: s.uuid(),
          subscriptionId: s.uuid().optional(),
          purchaseId: s.uuid().optional(),
          featureId: s.uuid(),
          limit: s.bigint().optional(),
          balance: s.bigint().optional(),
          resetInterval: s.enum("day", "week", "month", "year").optional(),
          nextResetAt: s.timestamp().optional(),
        },
        {
          customer: s.rel("synza_customer", "customerId"),
          subscription: s.rel("synza_subscription", "subscriptionId"),
          purchase: s.rel("synza_purchase", "purchaseId"),
          feature: s.rel("synza_feature", "featureId"),
        },
      )
      .indexOnly(["customerId", "subscriptionId", "purchaseId"])
      .compositeIndex(["customerId", "featureId"])
      .compositeIndex(["purchaseId", "featureId"])
      .compositeIndex(["subscriptionId", "featureId"]),
    synza_feature: s
      .table(
        {
          featureId: s.string(),
          kind: s.enum("boolean", "metered"),
          unit: s.string().optional(),
        },
        {},
      )
      .indexOnly(["featureId"]),
    synza_plan_version: s
      .table(
        {
          planId: s.string(),
          version: s.bigint(),
          commercialHash: s.string(),
          name: s.string().optional(),
          groupId: s.string().optional(),
          prices: s.json().optional(),
          priceCurrency: s.enum("usd", "eur").optional(),
        },
        {},
      )
      .compositeIndex(["planId", "commercialHash"])
      .compositeIndex(["planId", "version"]),
    synza_purchase: s
      .table(
        {
          customerId: s.uuid(),
          requestId: s.string().optional(),
          quantity: s.bigint(),
          interaction: s.enum("interactive", "hosted", "unattended"),
          route: s.enum("direct", "hosted", "unavailable"),
          planVersionId: s.uuid(),
          acceptedAt: s.timestamp().optional(),
        },
        {},
      )
      .compositeIndex(["customerId", "acceptedAt"])
      .compositeIndex(["customerId", "requestId"]),
    synza_stripe_customer: s
      .table(
        {
          customerId: s.uuid(),
          stripeCustomerId: s.string(),
          observedDefaultMethodId: s.string().optional(),
          preferenceObservedAt: s.timestamp().optional(),
        },
        {
          customer: s.rel("synza_customer", "customerId"),
        },
      )
      .indexOnly(["customerId", "stripeCustomerId"]),
    synza_stripe_subscription: s
      .table(
        {
          stripeCustomerMappingId: s.uuid(),
          paymentRoute: s.enum("direct", "checkout"),
          observationRevision: s.int().default(0),
          pendingMutation: s.string().optional(),
          stripeSubscriptionId: s.string().optional(),
          currentAssignmentId: s.uuid().optional(),
          replacementSubscriptionId: s.uuid().optional(),
          replacementInvoiceId: s.string().optional(),
          replacementAnchorAt: s.timestamp().optional(),
          stripeSubscriptionItemId: s.string().optional(),
          stripeSubscriptionScheduleId: s.string().optional(),
          status: s
            .enum(
              "incomplete",
              "incomplete_expired",
              "trialing",
              "active",
              "past_due",
              "canceled",
              "unpaid",
              "paused",
            )
            .optional(),
          trialEndsAt: s.timestamp().optional(),
          currentPeriodStartAt: s.timestamp().optional(),
          currentPeriodEndAt: s.timestamp().optional(),
          endedAt: s.timestamp().optional(),
          stripeCheckoutSessionId: s.string().optional(),
          stripeInvoiceId: s.string().optional(),
        },
        {
          stripeCustomerMapping: s.rel("synza_stripe_customer", "stripeCustomerMappingId"),
          currentAssignment: s.rel("synza_subscription", "currentAssignmentId"),
          replacement: s.rel("synza_subscription", "replacementSubscriptionId"),
        },
      )
      .indexOnly([
        "stripeCustomerMappingId",
        "stripeSubscriptionId",
        "currentAssignmentId",
        "replacementSubscriptionId",
        "replacementInvoiceId",
        "stripeCheckoutSessionId",
        "stripeInvoiceId",
        "stripeSubscriptionScheduleId",
      ]),
    synza_subscription: s
      .table(
        {
          customerId: s.uuid(),
          planVersionId: s.uuid(),
          billingInterval: s.enum("month", "year").optional(),
          billingIntervalCount: s.int().optional(),
          phase: s.enum("pending", "scheduled", "accepted", "closed"),
          sourceAssignmentId: s.uuid().optional(),
          timing: s.enum("immediate", "periodEnd").optional(),
          boundaryAt: s.timestamp().optional(),
          activatedAt: s.timestamp().optional(),
          eligibility: s.enum("eligible", "ineligible").optional(),
          accessEndsAt: s.timestamp().optional(),
          endedAt: s.timestamp().optional(),
        },
        {
          customer: s.rel("synza_customer", "customerId"),
          planVersion: s.rel("synza_plan_version", "planVersionId"),
          sourceAssignment: s.rel("synza_subscription", "sourceAssignmentId"),
          allocations: s.reverse("synza_entitlement", "subscription"),
        },
      )
      .indexOnly(["customerId", "planVersionId", "sourceAssignmentId"])
      .compositeIndex(["customerId", "phase"]),
  },
});

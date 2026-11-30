import { Schema } from "effect";
import { schema as s } from "jazz-tools";

import {
  AcceptedCoverageSchema,
  AccountingEventsSchema,
  DeductionsSchema,
} from "./billing.payloads.ts";

// Lookup indexes and relationships do not enforce uniqueness or ownership.
// Billing writes must validate those invariants in accepted serializable transactions.
export const billingTables = {
  /** Billing identities and host-authoritative profiles. */
  synza_customers: s
    .table(
      {
        /** Stable public Customer ID supplied by the host. */
        customerId: s.string(),
        /** Accepted billing email. */
        email: s.string().optional(),
        /** Accepted billing name. */
        name: s.string().optional(),
        /** Host-owned profile map; supplied maps replace it in full. */
        metadata: s
          .json({
            type: "object",
            additionalProperties: { type: "string" },
          })
          .optional(),
        /** Customer business order; unchanged on replay. */
        billingSequence: s.bigint().default(0n),
        /** Pending removal identity; kept until owned records are deleted. */
        removalId: s.uuid().optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {},
    )
    .indexOnly(["customerId", "recordedAt"]),

  /** Reusable Feature identities, independent of Plan limits. */
  synza_features: s
    .table(
      {
        /** Public catalog identifier shared across Plans. */
        featureId: s.string(),
        /** Capability kind; changing it requires a new Feature ID. */
        kind: s.enum("boolean", "metered"),
        /** Meaning of one metered Feature unit. */
        unit: s.string().optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {},
    )
    .indexOnly(["featureId"]),

  /** Retained exact Plan versions, not separate Product entities. */
  synza_products: s
    .table(
      {
        /** Public logical Plan ID shared by its versions. */
        planId: s.string(),
        /** Increasing version number retained across publication retries. */
        version: s.bigint(),
        /** Mutable display name; changes do not create a version. */
        name: s.string().optional(),
        /** Mutually exclusive Plan group. */
        groupId: s.string().optional(),
        /** Whether this version declares its Plan as the Group default. */
        isDefault: s.boolean().default(false),
        // Free Plans have no price; paid amounts are normalized cents.
        /** Fixed recurring price in whole cents, separate from Feature allowances. */
        amountMinor: s.bigint().optional(),
        /** Captured price currency. */
        currency: s.enum("usd", "eur").optional(),
        /** Charge recurrence, independent of allowance renewal. */
        billingInterval: s.enum("month", "year").optional(),
        /** Resolved merchant tax treatment. */
        taxTreatment: s.enum("inclusive", "exclusive").optional(),
        /** Accepted publication time. */
        publishedAt: s.timestamp().optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {},
    )
    .indexOnly(["planId"])
    .compositeIndex(["planId", "version"])
    .compositeIndex(["groupId", "isDefault"]),

  /** Feature inclusion terms owned by one exact Plan version. */
  synza_product_features: s
    .table(
      {
        /** Exact Plan version owning this inclusion. */
        planVersionId: s.uuid(),
        /** Internal reference to the reusable Feature. */
        featureId: s.uuid(),
        // Boolean inclusions have no metered terms.
        /** Whole units allocated per period. */
        limit: s.bigint().optional(),
        /** Allowance renewal interval, independent of billing. */
        resetInterval: s.enum("day", "week", "month", "year").optional(),
        /** Replacement behavior; omitted metered policy resolves to Fresh. */
        replacementPolicy: s.enum("fresh", "continue").optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {
        /** Exact Plan version owning these terms. */
        planVersion: s.rel("synza_products", "planVersionId"),
        /** Reusable Feature offered by this inclusion. */
        feature: s.rel("synza_features", "featureId"),
      },
    )
    .indexOnly(["planVersionId"])
    .compositeIndex(["planVersionId", "featureId"]),

  /** Customer assignments to exact Plan versions, separate from provider records. */
  synza_subscriptions: s
    .table(
      {
        /** Internal Customer reference for this assignment. */
        customerId: s.uuid(),
        /** Captured exact Plan version; later publication does not redirect it. */
        planVersionId: s.uuid(),
        /** Predecessor assignment. */
        sourceAssignmentId: s.uuid().optional(),
        /** Local assignment lifecycle, not a provider subscription status. */
        phase: s.enum("scheduled", "assigned", "ended"),
        /** Earliest scheduled activation; scheduling alone grants no access. */
        scheduledFor: s.timestamp().optional(),
        /** First accepted verified activation. */
        activationAcceptedAt: s.timestamp().optional(),
        /** Accepted effective activation instant; preserved on replay. */
        effectiveAt: s.timestamp().optional(),
        /** Customer business order of activation acceptance. */
        activationSequence: s.bigint().optional(),
        /** Accepted local assignment end, not a provider cancellation date. */
        endedAt: s.timestamp().optional(),
        /** Customer business order of accepted assignment end. */
        endSequence: s.bigint().optional(),
        /** Accepted access intervals; preserve gaps. Expiry does not end the assignment. */
        acceptedCoverage: s.json(Schema.toStandardJSONSchemaV1(AcceptedCoverageSchema)).default([]),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {
        /** Customer owning this assignment. */
        customer: s.rel("synza_customers", "customerId"),
        /** Exact Plan version assigned to the Customer. */
        planVersion: s.rel("synza_products", "planVersionId"),
        /** Original assignment targeted by this replacement. */
        sourceAssignment: s.rel("synza_subscriptions", "sourceAssignmentId"),
      },
    )
    .indexOnly(["customerId", "sourceAssignmentId"])
    .compositeIndex(["planVersionId", "phase", "customerId"]),

  /** Individual Feature allocations and exact allowance accounting. */
  synza_entitlements: s
    .table(
      {
        /** Internal Customer reference for this allocation. */
        customerId: s.uuid(),
        /** Assignment providing this allocation. */
        subscriptionId: s.uuid(),
        /** Exact inclusion supplying this allocation's terms. */
        productFeatureId: s.uuid(),
        /** Internal Feature reference; must match the inclusion. */
        featureId: s.uuid(),
        /** Previous allocation in the Continue lineage. */
        predecessorEntitlementId: s.uuid().optional(),
        // Boolean allocations have no metered accounting.
        /** Captured base allowance for the assigned inclusion. */
        limit: s.bigint().optional(),
        /** Original UTC schedule anchor; Continue preserves it. */
        anchorAt: s.timestamp().optional(),
        /** Base allocation and period identity; survives Continue replacements. */
        periodId: s.uuid().optional(),
        /** Calendar period number from the original schedule anchor. */
        periodOrdinal: s.bigint().optional(),
        /** Cumulative period base consumption, including inherited consumption. */
        baseConsumed: s.bigint().optional(),
        // Derive base remaining from limit and baseConsumed; do not store a second total.
        // Retain original boundary effects. Append corrections; never rewrite deductions.
        /** Historical boundary effects and appended replacement corrections. */
        accountingEvents: s.json(Schema.toStandardJSONSchemaV1(AccountingEventsSchema)).default([]),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {
        /** Customer owning this allocation. */
        customer: s.rel("synza_customers", "customerId"),
        /** Assignment controlling this allocation's eligibility. */
        subscription: s.rel("synza_subscriptions", "subscriptionId"),
        /** Exact versioned inclusion supplying the accounting terms. */
        productFeature: s.rel("synza_product_features", "productFeatureId"),
        /** Reusable Feature allocated to the Customer. */
        feature: s.rel("synza_features", "featureId"),
        /** Previous allocation continued without restarting its period. */
        predecessorEntitlement: s.rel("synza_entitlements", "predecessorEntitlementId"),
      },
    )
    .indexOnly(["subscriptionId", "customerId"])
    .compositeIndex(["customerId", "featureId"])
    .compositeIndex(["subscriptionId", "featureId"]),

  /** Lasting accepted report decisions, including business refusals. */
  synza_report_receipts: s
    .table(
      {
        /** Internal Customer reference scoping the report identity. */
        customerId: s.uuid(),
        /** Caller-supplied identity, unique per Customer rather than per Feature. */
        attemptId: s.string(),
        /** Internal Feature reference for the original report intent. */
        featureId: s.uuid(),
        /** Normalized requested whole units. */
        amount: s.bigint(),
        /** Synza decision instant accepted with the receipt; preserved on replay. */
        decidedAt: s.timestamp(),
        /** Customer business order of the original decision. */
        decisionSequence: s.bigint(),
        /** Whether the original decision accepted consumption. */
        success: s.boolean(),
        /** Requested amount on success; zero on refusal. */
        consumed: s.bigint(),
        /** Original deduction attribution; empty for refusals and unchanged on replay. */
        deductions: s.json(Schema.toStandardJSONSchemaV1(DeductionsSchema)),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {
        /** Customer whose report decision is retained. */
        customer: s.rel("synza_customers", "customerId"),
        /** Feature captured by the original report intent. */
        feature: s.rel("synza_features", "featureId"),
      },
    )
    .indexOnly(["customerId"])
    .compositeIndex(["customerId", "attemptId"])
    .compositeIndex(["customerId", "decisionSequence"])
    .compositeIndex(["customerId", "featureId", "decidedAt"]),
};

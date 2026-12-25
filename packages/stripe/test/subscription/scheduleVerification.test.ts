import type Stripe from "stripe";
import { expect, it } from "vitest";

import {
  inspectSchedule,
  matchesFinalPhase,
  matchesFuture,
  scheduleUpdate,
  singleItem,
  supportsAttachment,
} from "#subscription/schedule.ts";

const boundary = Date.UTC(2024, 1, 29, 12) / 1000;
const start = Date.UTC(2024, 0, 29, 12) / 1000;
const target = {
  row: { id: "next" },
  price: {
    providerPriceId: "price_next",
    currency: "usd",
    interval: "year",
    intervalCount: 1,
  },
} as const;

function fixture() {
  const invoice_settings = {
    account_tax_ids: null,
    custom_fields: null,
    description: null,
    footer: null,
    issuer: { type: "self" },
  };
  const settings = {
    collection_method: "charge_automatically",
    automatic_tax: { enabled: false, liability: null, disabled_reason: null },
    invoice_settings,
    default_payment_method: "pm_card",
  };
  const item = {
    id: "si_one",
    quantity: 1,
    price: { id: "price_now", currency: "usd" },
    current_period_start: start,
    current_period_end: boundary,
    discounts: [],
    tax_rates: [],
  };
  const sub = {
    ...settings,
    id: "sub_one",
    customer: "cus_one",
    schedule: "sched_one",
    currency: "usd",
    items: { object: "list", has_more: false, data: [item] },
  } as unknown as Stripe.Subscription;
  const current = {
    ...settings,
    currency: "usd",
    billing_cycle_anchor: null,
    discounts: [],
    add_invoice_items: [],
    start_date: start,
    end_date: boundary,
    proration_behavior: "create_prorations",
    metadata: { synza_subscription_id: "predecessor", other: "keep" },
    items: [{ price: "price_now", quantity: 1, metadata: { other: "item" } }],
  } as unknown as Stripe.SubscriptionSchedule.Phase;
  const future = {
    currency: "usd",
    start_date: boundary,
    end_date: Date.UTC(2025, 1, 28, 12) / 1000,
    billing_cycle_anchor: "phase_start",
    proration_behavior: "none",
    metadata: { synza_subscription_id: "next" },
    items: [{ price: "price_next", quantity: 1 }],
  } as unknown as Stripe.SubscriptionSchedule.Phase;
  const schedule = {
    id: "sched_one",
    status: "active",
    subscription: sub.id,
    customer: { id: sub.customer },
    default_settings: { ...settings, billing_cycle_anchor: "automatic" },
    current_phase: { start_date: start, end_date: boundary },
    phases: [current, future],
    end_behavior: "release",
  } as unknown as Stripe.SubscriptionSchedule;
  return { sub, schedule, current, future };
}

// @lat: [[stripe#Subscription operations]]
it("requires a complete automatic collection with one matching item", () => {
  const { sub } = fixture();
  const terms = { providerPriceId: "price_now", currency: "usd" } as const;
  const item = sub.items.data[0]!;
  expect(singleItem(sub, terms)).toBe(item);
  expect(singleItem(sub, target.price)).toBeUndefined();
  expect(singleItem({ ...sub, currency: "eur" }, terms)).toBeUndefined();
  expect(singleItem({ ...sub, collection_method: "send_invoice" }, terms)).toBeUndefined();
  expect(singleItem({ ...sub, items: { ...sub.items, has_more: true } }, terms)).toBeUndefined();
  sub.items.data.push(item);
  expect(singleItem(sub, terms)).toBeUndefined();
  sub.items.data.pop();
  item.quantity = 2;
  expect(singleItem(sub, terms)).toBeUndefined();
});

it("rejects unsupported terms before attachment and on attached schedules", () => {
  const { sub, schedule } = fixture();
  sub.schedule = null;
  expect(supportsAttachment(sub)).toBe(true);
  for (const change of [
    { discounts: ["di_one"] },
    { automatic_tax: { ...sub.automatic_tax, enabled: true } },
    { invoice_settings: { ...sub.invoice_settings, footer: "custom" } },
    { description: "custom" },
  ]) {
    expect(supportsAttachment({ ...sub, ...change })).toBe(false);
    expect(inspectSchedule(schedule, { ...sub, ...change, schedule })).toBeUndefined();
  }
  sub.items.data[0]!.discounts = ["di_one"];
  expect(supportsAttachment(sub)).toBe(false);
});

it("checks both links, current phase, defaults and every remaining item", () => {
  const { sub, schedule, current, future } = fixture();
  current.metadata = null;
  schedule.phases.unshift({ ...current, start_date: 1, end_date: start });
  const owned = inspectSchedule(schedule, sub)!;
  expect(owned.current).toBe(current);
  expect(owned.future).toBe(future);
  expect(matchesFinalPhase(owned, null)).toBe(false);
  for (const change of [
    { status: "released" },
    { subscription: "sub_other" },
    { customer: "cus_other" },
    { current_phase: { start_date: start, end_date: boundary + 1 } },
    { phases: [current, future, future] },
    { phases: [{ ...current, description: "custom" }] },
    { phases: [{ ...current, items: future.items }] },
    { phases: [current, { ...future, items: [...future.items, ...future.items] }] },
  ]) {
    expect(inspectSchedule({ ...schedule, ...change }, sub)).toBeUndefined();
  }
  expect(inspectSchedule(schedule, { ...sub, schedule: "other" })).toBeUndefined();
  schedule.default_settings.invoice_settings.description = "custom";
  expect(inspectSchedule(schedule, sub)).toBeUndefined();
});

it("requires matching trial terms and preserves the paid-term boundary", () => {
  const { sub, schedule, current } = fixture();
  sub.status = "trialing";
  sub.trial_end = boundary;
  expect(inspectSchedule(schedule, sub)).toBeUndefined();
  current.trial_end = boundary;
  expect(inspectSchedule(schedule, sub)?.current).toBe(current);
  expect(scheduleUpdate(current, target).phases?.[0].trial_end).toBe(boundary);
  sub.trial_end = boundary + 1;
  expect(inspectSchedule(schedule, sub)).toBeUndefined();
});

it("preserves the current phase and changes only the future and end behavior", () => {
  const { current } = fixture();
  const retained = {
    start_date: start,
    end_date: boundary,
    currency: "usd",
    items: [{ price: "price_now", quantity: 1, metadata: { other: "item" } }],
    metadata: { synza_subscription_id: "predecessor", other: "keep" },
    collection_method: "charge_automatically",
    default_payment_method: "pm_card",
    automatic_tax: { enabled: false },
    proration_behavior: "create_prorations",
  };
  for (const change of ["resume", "cancel"] as const) {
    expect(scheduleUpdate(current, change)).toEqual({
      end_behavior: change === "resume" ? "release" : "cancel",
      proration_behavior: "none",
      phases: [retained],
    });
  }
  expect(scheduleUpdate(current, target)).toEqual({
    end_behavior: "release",
    proration_behavior: "none",
    phases: [
      retained,
      {
        start_date: boundary,
        duration: { interval: "year", interval_count: 1 },
        currency: "usd",
        items: [{ price: "price_next", quantity: 1 }],
        billing_cycle_anchor: "phase_start",
        proration_behavior: "none",
        metadata: { synza_subscription_id: "next" },
      },
    ],
  });
});

it("requires one full target cycle, including leap day adjustment", () => {
  const { schedule, sub, future } = fixture();
  const owned = inspectSchedule(schedule, sub)!;
  expect(matchesFuture(owned, target, boundary)).toBe(true);
  expect(matchesFuture(owned, target, boundary + 1)).toBe(false);
  expect(matchesFuture({ ...owned, endBehavior: "cancel" }, target, boundary)).toBe(false);
  expect(matchesFuture(owned, { ...target, row: { id: "other" } }, boundary)).toBe(false);
  for (const change of [
    { providerPriceId: "price_other" },
    { intervalCount: 2 },
    { currency: "eur" },
  ] as const) {
    expect(
      matchesFuture(owned, { ...target, price: { ...target.price, ...change } }, boundary),
    ).toBe(false);
  }
  future.billing_cycle_anchor = "automatic";
  expect(matchesFuture(owned, target, boundary)).toBe(false);
  future.billing_cycle_anchor = "phase_start";
  future.proration_behavior = "always_invoice";
  expect(matchesFuture(owned, target, boundary)).toBe(false);
});

// @lat: [[stripe#Subscription operations]]
it.each([
  ["2023-01-31", 1, "2023-02-28"],
  ["2024-01-31", 1, "2024-02-29"],
  ["2024-11-30", 3, "2025-02-28"],
] as const)("verifies a Stripe phase from %s for %i months", (from, intervalCount, until) => {
  const { schedule, current, future, sub } = fixture();
  const seconds = Date.parse(`${from}T12:00:00Z`) / 1000;
  current.start_date = schedule.current_phase!.start_date = seconds - 86400;
  current.end_date = schedule.current_phase!.end_date = future.start_date = seconds;
  future.end_date = Date.parse(`${until}T12:00:00Z`) / 1000;
  const monthly = {
    ...target,
    price: { ...target.price, interval: "month", intervalCount },
  } as const;
  const owned = inspectSchedule(schedule, sub)!;
  expect(matchesFuture(owned, monthly, seconds)).toBe(true);
  future.end_date += 86400;
  expect(matchesFuture(owned, monthly, seconds)).toBe(false);
});

it("rejects custom future terms and conflicting expanded Prices", () => {
  const { schedule, sub, future } = fixture();
  const item = future.items[0]!;
  for (const change of [
    { default_payment_method: "pm_other" },
    {
      invoice_settings: {
        ...sub.invoice_settings,
        custom_fields: [{ name: "X", value: "Y" }],
        days_until_due: null,
      },
    },
    { items: [{ ...item, billing_thresholds: { usage_gte: 5 } }] },
    { items: [{ ...item, price: { id: "price_next", deleted: true } }] },
  ]) {
    const changed = { ...future, ...change } as Stripe.SubscriptionSchedule.Phase;
    schedule.phases[1] = changed;
    expect(inspectSchedule(schedule, sub)).toBeUndefined();
  }
});

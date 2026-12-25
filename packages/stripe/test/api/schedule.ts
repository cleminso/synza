/* Model Stripe Schedule attachment, phase edits and transition on the checkout transport. */
import { vi } from "vitest";

import type { checkout } from "./checkout.ts";

const base = "/v1/subscription_schedules";

export function simulateSchedule(fixture: ReturnType<typeof checkout>) {
  const { item, subscription, state, calls } = fixture;
  const boundary = Math.floor(vi.getRealSystemTime() / 1000) + 600;
  item.current_period_end = boundary;
  item.current_period_start = boundary - 90 * 86400;
  const remote = Object.assign(subscription, {
    trial_end: null as number | null,
    schedule: null as string | null,
    pending_update: null,
    billing_cycle_anchor: item.current_period_start,
    billing_mode: { type: "flexible" },
    discounts: [] as string[],
    default_tax_rates: [],
    automatic_tax: { enabled: false },
    invoice_settings: { issuer: { type: "self" }, account_tax_ids: null },
  });
  const schedule = {
    object: "subscription_schedule",
    id: "sub_sched_one",
    customer: remote.customer,
    subscription: remote.id as string | null,
    released_subscription: null as string | null,
    status: "active",
    billing_mode: remote.billing_mode,
    default_settings: {
      collection_method: remote.collection_method,
      billing_cycle_anchor: "automatic",
      automatic_tax: remote.automatic_tax,
      invoice_settings: remote.invoice_settings,
    },
    metadata: {},
    current_phase: { start_date: item.current_period_start, end_date: boundary },
    phases: [] as ReturnType<typeof phase>[],
    end_behavior: "release",
  };
  const edits: URLSearchParams[] = [];
  const control = { loseEdit: false, refuseEdit: false, beforeEdit: async () => {} };
  state.schedule = async (path, body) => {
    if (path === base && body.get("from_subscription") === remote.id && !remote.schedule) {
      if (schedule.phases.length) schedule.id = "sub_sched_next";
      remote.schedule = schedule.id;
      schedule.current_phase = {
        start_date: item.current_period_start,
        end_date: item.current_period_end,
      };
      schedule.phases = [
        phase(item.current_period_start, item.current_period_end, item.price.id, {
          ...remote.metadata,
        }),
      ];
      schedule.phases[0].trial_end = remote.trial_end;
    } else if (path === `${base}/${schedule.id}/release` && remote.schedule) {
      remote.schedule = schedule.subscription = null;
      schedule.released_subscription = remote.id;
      schedule.status = "released";
      if (body.get("preserve_cancel_date") !== "true") remote.cancel_at = null;
      return Response.json({ ...schedule, current_phase: null });
    } else if (path !== `${base}/${schedule.id}`) {
      return refusal("schedule");
    } else if (calls.at(-1) === `POST ${path}`) {
      edits.push(body);
      await control.beforeEdit();
      if (!remote.schedule || control.refuseEdit) return refusal("phases[1][items][0][price]");
      const current = readPhase(body, 0, item.current_period_start);
      const phases = [current];
      if (body.has("phases[1][items][0][price]")) {
        phases.push(readPhase(body, 1, current.end_date));
      }
      schedule.phases = phases;
      schedule.end_behavior = body.get("end_behavior") ?? schedule.end_behavior;
      Object.assign(schedule.metadata, metadata(body, "metadata"));
      remote.cancel_at = schedule.end_behavior === "cancel" ? phases.at(-1)!.end_date : null;
      if (control.loseEdit) return Response.json({});
    }
    const expand = [...body].some(
      ([key, value]) => key.startsWith("expand") && value.split(".")[0] === "subscription",
    );
    return Response.json({
      ...schedule,
      subscription: expand && schedule.subscription ? remote : schedule.subscription,
    });
  };

  function apply(status = "active") {
    const target = schedule.phases[1];
    item.id = "si_changed";
    item.price = { id: target.items[0].price };
    remote.billing_cycle_anchor = item.current_period_start = target.start_date;
    item.current_period_end = target.end_date;
    schedule.current_phase = { start_date: target.start_date, end_date: target.end_date };
    remote.metadata = { ...remote.metadata, ...target.metadata };
    remote.status = status;
    const draft = structuredClone(fixture.invoice);
    draft.id = "in_change_draft";
    draft.status = "draft";
    draft.billing_reason = "subscription_update";
    draft.created = draft.period_start = target.start_date;
    draft.period_end = target.end_date;
    draft.parent.subscription_details.metadata = remote.metadata;
    draft.payments.data = [];
    Object.assign(draft.status_transitions, { finalized_at: null });
    state.adjustments.set(draft.id, draft);
    remote.latest_invoice = draft;
  }

  return { remote, schedule, boundary, edits, control, apply };
}

function metadata(body: URLSearchParams, prefix: string) {
  return Object.fromEntries(
    [...body]
      .filter(([key]) => key.startsWith(`${prefix}[`))
      .map(([key, value]) => [key.slice(prefix.length + 1, -1), value]),
  );
}

function phase(start: number, end: number, price: string, fields: Record<string, string>) {
  return {
    trial_end: null as number | null,
    start_date: start,
    end_date: end,
    billing_cycle_anchor: "automatic",
    collection_method: "charge_automatically",
    proration_behavior: "create_prorations",
    currency: "usd",
    metadata: fields,
    discounts: [] as string[],
    default_tax_rates: [],
    add_invoice_items: [],
    items: [{ price, quantity: 1, metadata: {}, discounts: [], tax_rates: [] }],
  };
}

function readPhase(body: URLSearchParams, index: number, start: number) {
  const prefix = `phases[${index}]`;
  const get = (key: string) => body.get(`${prefix}[${key}]`);
  const from = Number(get("start_date") ?? start);
  const until = new Date(from * 1000);
  const count = Number(get("duration][interval_count") ?? 1);
  const months = get("duration][interval") === "year" ? 12 : 1;
  const day = until.getUTCDate();
  until.setUTCMonth(until.getUTCMonth() + months * count + 1, 0);
  until.setUTCDate(Math.min(day, until.getUTCDate()));
  const result = phase(
    from,
    Number(get("end_date") ?? until.getTime() / 1000),
    get("items][0][price") ?? "",
    metadata(body, `${prefix}[metadata]`),
  );
  result.billing_cycle_anchor = get("billing_cycle_anchor") ?? result.billing_cycle_anchor;
  if (get("trial_end")) result.trial_end = Number(get("trial_end"));
  result.proration_behavior = get("proration_behavior") ?? result.proration_behavior;
  result.items[0].quantity = Number(get("items][0][quantity") ?? 1);
  return result;
}

function refusal(param: string) {
  return Response.json(
    { error: { type: "invalid_request_error", code: "resource_missing", param } },
    { status: 400 },
  );
}

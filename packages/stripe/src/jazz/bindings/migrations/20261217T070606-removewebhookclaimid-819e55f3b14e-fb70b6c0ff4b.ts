import { schema as s, migration as m } from "jazz-tools";

export default m.defineMigration({
  migrate: {
    synza_stripe_webhook_event: {
      claimId: m.drop.uuid({ backwardsDefault: null }),
    },
  },
  fromHash: "819e55f3b14e",
  toHash: "fb70b6c0ff4b",
  from: {
    synza_stripe_webhook_event: s
      .table(
        {
          stripeEventId: s.string(),
          eventType: s.string(),
          stripeResourceId: s.string(),
          status: s.enum("processing", "processed", "failed"),
          payload: s.json(),
          attemptCount: s.int().default(0),
          claimId: s.uuid().optional(),
          claimedAt: s.timestamp(),
          lastFailureCode: s.string().optional(),
          processedAt: s.timestamp().optional(),
        },
        {},
      )
      .indexOnly(["stripeEventId"])
      .compositeIndex(["eventType", "stripeResourceId"]),
  },
  to: {
    synza_stripe_webhook_event: s
      .table(
        {
          stripeEventId: s.string(),
          eventType: s.string(),
          stripeResourceId: s.string(),
          status: s.enum("processing", "processed", "failed"),
          payload: s.json(),
          attemptCount: s.int().default(0),
          claimedAt: s.timestamp(),
          lastFailureCode: s.string().optional(),
          processedAt: s.timestamp().optional(),
        },
        {},
      )
      .indexOnly(["stripeEventId"])
      .compositeIndex(["eventType", "stripeResourceId"]),
  },
});

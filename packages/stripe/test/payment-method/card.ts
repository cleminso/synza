export function rejectCard(param: string) {
  const error = { type: "invalid_request_error", param, message: "Invalid payment method" };
  return Response.json({ error }, { status: 400 });
}

export function customerWithDefault(stripeCustomerId: string, id: string | null, type = "card") {
  return Response.json({
    object: "customer",
    id: stripeCustomerId,
    invoice_settings: {
      default_payment_method:
        id === null ? null : { object: "payment_method", id, customer: stripeCustomerId, type },
    },
  });
}

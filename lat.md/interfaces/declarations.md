# Feature and Plan declarations

This contract defines Synza's agreed Feature and Plan declaration API. It defines the target interface, not implemented exports or complete TypeScript signatures.

## Table of contents

Read the declaration shape, validation contract, and remaining interface work.

- [Feature and Plan declarations](#feature-and-plan-declarations)
- [Validation](#validation)
- [Interface completion](#interface-completion)

## Feature and Plan declarations

Synza provides synchronous `feature` and `plan` declarations. A declared Feature is callable to create an inclusion with Plan-specific terms.

```ts
const messages = feature({
  id: "messages",
  kind: "metered",
  unit: "message",
});

const pro = plan({
  id: "pro",
  includes: [
    messages({ limit: 2_000, reset: "month" }),
  ],
  price: { amount: 20, interval: "month" },
});
```

The example shows the agreed base shape. Its IDs and values are illustrative.

Feature declaration inputs, callable metadata, and inclusions use `kind` to distinguish Boolean and metered Features.

Metered inclusions configure only the limit and reset interval. Replacement always uses Fresh; neither replacement nor renewal has a policy selector. Reject `replacementPolicy` inputs. [[catalog#Plan feature terms|Catalog terms]] owns versioning; [[allowances|Allowances]] owns outcomes.

[[catalog#Pricing, currency, and amount units|Catalog pricing]] owns price units and currency. The declaration API does not define separate pricing or allowance rules.

## Validation

Declaration validation throws synchronously. [[catalog#Catalog validation|Catalog validation]] owns rejection conditions and the requirement to reject invalid declarations before persistence or provider work.

## Interface completion

[[billingApi#Interface completion|Billing API]] owns configured identifier inference, string fallbacks, historical identifier access, and runtime validation.

Validation-error details remain interface work.

[[setup#Interface completion|Setup and lifecycle]] owns configuration assembly. Syntax examples add no replacement or renewal policy choices.

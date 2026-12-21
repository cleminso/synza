/* Acquire the billing application in the host's Effect scope. */
export {
  createScopedSynza as createSynza,
  type EffectBilling as Billing,
} from "./setup/createSynza.ts";
export { SynzaError } from "./api/error.ts";
export type * from "./index.ts";

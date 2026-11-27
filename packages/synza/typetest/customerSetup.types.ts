import type { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import {
  upsertCustomer,
  type CustomerError,
  type CustomerTables,
  type UpsertCustomerInput,
} from "synza/effect";
import type { CustomerProvider } from "../src/customer/customer.ts";

type CustomerResult = {
  readonly id: string;
  readonly email?: string | undefined;
  readonly name?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
};

// @lat: [[appEvents#Registration and payload]]
// Internal callback wiring must not add a public argument or required Effect service.
export function preservesCustomerSetupSurface(
  db: JazzDb,
  tables: CustomerTables,
  input: UpsertCustomerInput,
  provider: CustomerProvider,
) {
  const operation: (
    db: JazzDb,
    tables: CustomerTables,
    input: UpsertCustomerInput,
    provider: CustomerProvider,
  ) => Effect.Effect<CustomerResult, CustomerError> = upsertCustomer;
  return operation(db, tables, input, provider);
}

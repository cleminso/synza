// @lat: [[billingApi#Shared errors]]
export class SynzaError extends Error {
  readonly code: string;
  readonly status?: number | undefined;

  constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly status?: number | undefined;
  }) {
    super(options.message);
    this.name = "SynzaError";
    this.code = options.code;
    this.status = options.status;
  }
}

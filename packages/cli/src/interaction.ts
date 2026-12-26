/* Keep operator messages separate from arbitrary exceptions and provider responses. */
import { Effect, Redacted } from "effect";
import { CliError, Prompt } from "effect/cli";

export function problem(userMessage: string, cause?: unknown) {
  return new CliError.UserError({ userMessage, cause: Redacted.make(cause) });
}

export function confirm(message: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    return Effect.fail(
      problem("Confirmation requires a terminal. Use --yes to approve this command."),
    );
  return Prompt.run(Prompt.Confirm({ message })).pipe(
    Effect.mapError((cause) => problem("Cancelled.", cause)),
  );
}

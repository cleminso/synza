export { PurchaseError, resolveDestinations } from "#subscriptions/selection.ts";
export type { PurchaseInput, SubscribeResult } from "#subscriptions/selection.ts";
export {
  activateFreeAssignment,
  activatePaidAssignment,
  scheduleAssignment,
  activateScheduledAssignment,
  acceptAssignmentCoverage,
  terminateAssignment,
  clearFutureAssignment,
  retireScheduledAssignment,
} from "#subscriptions/assignments.ts";
export type {
  AssignmentTables,
  SubscriptionTables,
  VerifiedAssignmentCoverage,
  VerifiedSourceCancellation,
} from "#subscriptions/assignments.ts";
export { assignmentStateAt } from "#subscriptions/assignments.ts";
export { assignmentCoverageChangeAt } from "#subscriptions/assignments.ts";
export { notifySubscriptionChange } from "#customers/notify.ts";
export type { SubscriptionCallbacks } from "#customers/notify.ts";
export { selectPaidPurchaseTransition } from "#subscriptions/selection.ts";
export { hasLiveScheduledAssignment, resolveCapturedSelection } from "#subscriptions/occupancy.ts";
export { subscribe } from "#subscriptions/public.ts";
export {
  subscribe as subscribeWithIntegration,
  selectSubscription,
} from "#subscriptions/select.ts";
export {
  readPurchase,
  derivePurchase,
  purchaseStore,
  insertPurchase,
  recordPurchaseOutcome,
} from "#subscriptions/purchases.ts";
export type {
  PurchaseIntegration,
  PurchaseStore,
  PurchaseAssignmentFacts,
  PurchaseOperationFacts,
  PurchaseSelection,
  PurchaseDecision,
  PurchaseIntent,
  PurchaseSourceFacts,
  PurchaseVersion,
  PurchaseCoreTables,
  PurchaseRow,
} from "#subscriptions/integration.ts";
export {
  completePurchase,
  completeAssignmentLifecycle,
  CompletionEvidenceInvalid,
  CompletionConflict,
} from "#subscriptions/complete.ts";
export type {
  PurchaseCompletionEvidence,
  StagedPurchaseCompletion,
  AssignmentLifecycleEvidence,
  ClearedPurchase,
} from "#subscriptions/complete.ts";

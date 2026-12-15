---
name: preserve-failure-meaning
subject: Effect code that classifies failures from external calls and returned data.
requirement: Translate only recognized external failures. Distinguish an absent
  result, an unavailable read, malformed data, a confirmed rejection, and an
  uncertain write. Preserve unexpected exceptions as defects and interruption
  as interruption.
purpose: Prevent callers from retrying unsafe writes or treating bugs as outages.
---

A provider SDK can wrap a JSON parse failure in the same error class as a service failure. Check the structured cause before applying a general classification. A malformed reply to a write does not prove that the write failed.

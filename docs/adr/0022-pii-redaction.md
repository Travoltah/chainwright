# 0022: PII redaction in the gateway with keyed placeholders

- Status: Accepted
- Date: 2026-11-27

## Context

[ADR 0006](0006-llm-gateway.md) requires that personal data is redacted before any LLM call. Requests from the
Author carry flow text, dataset column names, page snapshots and API definitions; any of these can hold phone
numbers, emails, account numbers, ID numbers or names, especially when testers copy real-looking data into a
flow. The model often needs to repeat a value in its answer (an email address in a step it writes), so the
caller must get the value back.

## Decision

1. **The gateway redacts every outgoing string** before routing: the system prompt and every message's text.
   The JSON Schema and `replay` (provider data from an earlier answer) are passed on unchanged.
2. **Detectors are patterns with checks, in priority order** (`services/llm-gateway/src/redaction/detectors.ts`):
   - email addresses;
   - national IDs: values after a label (`National ID:`, `id_number`, `passport no`, `NIN`, `SSN`), South
     African ID numbers (date and Luhn check), US SSNs, UK National Insurance numbers;
   - accounts: IBANs (mod-97 check), payment cards (Luhn check), values after an account label;
   - phone numbers (MSISDN): values after a phone label, `+` or `00` international numbers, numbers that start
     with an African or other common country code, national numbers that start with `0`;
   - names: after a title (`Mr`, `Dr`, ...), after "my name is", after a role word (`customer`, `beneficiary`,
     ...), and the values of person-name fields (`firstName`, `last_name`, `holderName`, ...), in any alphabet.
   Labels also match inside JSON that is itself inside a JSON string (escaped quotes).
3. **Keyed placeholders.** A value becomes `[KIND_xxxxxx]`, where `xxxxxx` is from an HMAC of the value with a
   key derived from `CW_GATEWAY_TOKEN`. The same value gets the same placeholder in every request, so a retry
   that resends earlier turns, the provider's `replay` and prompt caching all line up, with no state kept between
   calls. Without the key, the provider cannot test guesses (there are few enough phone numbers to try them all).
4. **Values are restored only into the answer's `text`**, and only for placeholders made for this request; in a
   JSON answer they are escaped for a JSON string. `replay` keeps the placeholders, because it goes back to
   the provider.
5. **Settings in the gateway file**: `redaction.enabled` (default true), `redaction.disable` (kinds) and
   `redaction.allow` (exact values, such as published test numbers).
6. **Counted, not logged.** The call log shows how many distinct values of each kind were replaced; values are
   never logged.

## Consequences

- Personal data in flows, pages and API definitions does not reach the model, and the Author's output still
  contains the real values.
- Detection is pattern-based. Free-text names without a title, label or role word ("ask Peter about it"), postal
  addresses and dates of birth are not caught. A named-entity model could be added behind the same interface
  if customers need it.
- Some non-personal values are redacted too (test numbers in example datasets, `git@github.com`). This costs the
  model some context, not correctness, because values are restored; `redaction.allow` removes known ones.
- Calls that skip the gateway (`cw author` straight to a provider) are not redacted. Teams that need redaction
  use `--gateway`.

## Alternatives considered

- **Numbered placeholders per request (`[PHONE_1]`):** simpler, but a retry would number values differently
  from the `replay` the provider already holds, and prompt caching would break between calls.
- **Unkeyed hashes:** a provider could hash every phone number in a country and match them.
- **A named-entity recognition model (for example Presidio):** finds more names, but adds a Python service and a
  model download, and misses as much as it finds on test-automation text. Kept as a later option.
- **Redact in each caller:** every caller would need the same detectors and the same rules, and direct calls
  would bypass them anyway.

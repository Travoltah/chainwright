# 0025: Free and low-cost models in the gateway catalogue

- Status: Accepted
- Date: 2026-11-28

## Context

The team wants many alternatives to Claude, especially free and low-cost models, to choose from on the gateway
dashboard (ADR 0024). In November 2026 the free options are narrower than they were:

- **NVIDIA** (build.nvidia.com) hosts several models free for development, about 40 requests a minute. It retires
  models without much notice: `openai/gpt-oss-120b` went on 2026-09-03.
- **Google Gemini** has a free tier with small daily limits (reported at about 20 requests a day on Flash).
  Google's terms say free-tier prompts and answers are used to improve its products.
- **Groq** has a free tier for a few models, including `openai/gpt-oss-120b` and `gpt-oss-20b`.
- **OpenRouter** offers about ten `:free` models (20 a minute, 50 a day, or 1,000 a day after buying $10 of credit)
  and one key for hundreds of low-cost paid models. Free providers may train on prompts.
- **xAI** (Grok) has no free API tier; its models are paid only.

## Decision

1. **The built-in catalogue moves to `services/llm-gateway/src/catalogue.ts`** and grows to 32 models in six
   groups: Anthropic, NVIDIA, Google Gemini, Groq, OpenRouter and xAI. Each provider has one key variable
   (`NVIDIA_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY`), passed only to the
   gateway.
2. **A price is the price of the tier the entry describes.** Free-tier entries cost 0. When a team turns on
   billing (for example on Gemini), it sets the paid price under `models:`; each Gemini note says what that is.
   OpenRouter prices and IDs were checked against OpenRouter's public model list on 2026-11-28.
3. **Models have a `group` and a `note`**, and so can entries in the gateway file. The dashboard groups models by
   provider, tags free ones, shows the note (rate limits, data use, speed), and can hide models whose key is not
   set. A file entry that replaces a built-in model keeps its group but not its note.
4. **Free tiers that train on prompts are allowed, with a warning in the note.** Redaction (ADR 0022) still runs
   before every call, so personal data in test intents does not reach them. Choosing such a model is the operator's
   decision.
5. **JSON:** models that do not support strict JSON Schemas (per OpenRouter's list) use `jsonMode: object`; the
   rest use the default, with the automatic fallback from ADR 0024.
6. **Startup** logs how many models are ready and which key variables would add more.

## Consequences

- Anyone with one free key (NVIDIA, Gemini, Groq or OpenRouter) can run the Author at no cost.
- Free-tier quotas are small. The dashboard shows the limits; a 429 from a provider reaches the caller as a rate
  limit error.
- The catalogue will go stale as providers retire models and change prices. A retired model fails with a clear
  "no longer offers model" error; it is replaced in the catalogue, or under `models:` without waiting for a
  release. Model IDs for Gemini, Groq and xAI follow each provider's naming but were not called live, because no key
  for them was available when this was written.

## Alternatives considered

- **Only OpenRouter:** one key for everything, but it adds a middleman, and its free daily limit is lower than
  NVIDIA's.
- **Fetch the catalogue from providers at startup:** always current, but every provider lists models differently,
  most lists have no prices, and startup would depend on several outside services.
- **Leave out free tiers that train on prompts:** safer by default, but redaction already covers personal data
  and the team asked for free options. The note makes the trade-off visible.

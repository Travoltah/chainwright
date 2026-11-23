# Writing flows

This guide builds a small process test step by step. The complete reference is the
[flow format](../reference/flow-format.md).

## 1. Name the process

Create `flows/orders/place-order.flow.yaml`:

```yaml
flow: Place an order and pay
id: orders.place-and-pay
tags: [smoke, orders]
requirement: JIRA:SHOP-120
context:
  quantity: 2
  unitPrice: 150
```

`context` holds values that every step can use, such as `${quantity}`.

## 2. Add the first step and save a value

```yaml
steps:
  - id: create_order
    name: Create an order for two items
    channel: api
    request:
      method: POST
      url: "${env.shopApi}/orders"
      headers: { Authorization: "Bearer ${secrets.shop_token}" }
      body: { sku: "BOOK-1", quantity: "${quantity}" }
    extract: { orderId: body.id, total: body.total }
    assert:
      status: 201
      body.total: "${quantity * unitPrice}"
```

- `extract` saves `body.id` as `orderId` and `body.total` as `total` for later steps.
- `assert` checks the status and the total, using arithmetic on context values.
- The token comes from `${secrets.shop_token}`, never from the file.

## 3. Chain the next step

```yaml
  - id: pay
    name: Pay for the order
    channel: api
    request:
      method: POST
      url: "${env.shopApi}/orders/${create_order.orderId}/payments"
      headers: { Authorization: "Bearer ${secrets.shop_token}" }
      body: { amount: "${create_order.total}" }
    retry: { attempts: 3, delay: 2s }
    assert:
      status: "gte:200"
      body.state: PAID
```

`${create_order.orderId}` reads the value saved by the first step. Validation fails if you
reference a step that runs later or does not exist.

## 4. Describe steps you cannot automate yet in plain English

```yaml
  - id: confirm_in_backoffice
    channel: web
    intent: >
      In the back office, open order ${create_order.orderId} and confirm
      the status shows Paid.
```

An intent-only step validates today and shows as `not_compiled` when run, which makes the run
`incomplete` rather than `failed`. The AI author (planned) will compile it into actions.

## 5. Clean up

```yaml
teardown:
  - id: cancel
    channel: api
    request:
      method: DELETE
      url: "${env.shopApi}/orders/${create_order.orderId}"
      headers: { Authorization: "Bearer ${secrets.shop_token}" }
```

Teardown always runs. If `create_order` never ran, this step is skipped with a message instead of failing.

## 6. Environment and secrets

`env/staging.yaml`:

```yaml
env:
  shopApi: https://shop.staging.example.com
```

Run it:

```bash
export CW_SECRET_SHOP_TOKEN=...     # PowerShell: $env:CW_SECRET_SHOP_TOKEN = "..."
cw validate flows/
cw run flows/orders/place-order.flow.yaml --env-file env/staging.yaml --junit reports/orders.junit.xml
```

The token is masked as `••••` in all output and reports.

## Checklist

- Every step has a clear `name` or `intent`, so the business view reads as a process.
- Values flow through `extract` and `${...}`, not hard-coded IDs.
- Checks cover what the business cares about (state, amounts, messages), not only status codes.
- Cleanup returns test data to a known state.
- No secrets in the file; `cw validate` shows no warnings.

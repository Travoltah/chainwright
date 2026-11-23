# Integrations

> Status: planned. The connector SDK and connectors are not built yet. Today, CI tools integrate through
> the `cw` CLI and JUnit reports ([CI guide](../guides/ci-integration.md)).

## Connector model

Every connector is built on one SDK and declares up to four capabilities:

| Capability | Meaning | Example |
|---|---|---|
| Trigger | Starts runs from outside events | GitHub pull request, Figma version published |
| Source | Pulls requirements, specs, designs | Jira stories, OpenAPI specs, Figma prototypes |
| Sink | Pushes results, test cases, defects | Jira defects, TestRail results, Excel exports |
| Notify | Sends messages | Slack, Teams, email, PagerDuty |

```ts
export interface Connector {
  id: string;                                  // "figma", "jira", ...
  auth: OAuth2Config | ApiTokenConfig;
  triggers?: Record<string, TriggerHandler>;   // inbound webhooks -> runs
  sources?: Record<string, SourceHandler>;     // pull specs, designs, requirements
  sinks?: Record<string, SinkHandler>;         // push results, cases, defects
  notify?: NotifyHandler;
  verifyWebhook?(req: RawRequest, secret: string): boolean; // HMAC
  health(ctx: ConnectorContext): Promise<HealthStatus>;
}
```

Rules every connector follows:

- Credentials use OAuth 2.0 where the service offers it and are stored in the vault, never in the database or test files.
- Inbound webhooks are verified by HMAC signature.
- Outbound writes go through an outbox with retries and idempotency keys, so a retry never creates a duplicate Jira defect.
- Each connector reports its health, including token expiry, on the Integrations screen.

## Catalogue

| Category | Tools |
|---|---|
| Source control | GitHub, GitLab, Bitbucket, Azure Repos |
| CI/CD | Jenkins, GitHub Actions, GitLab CI, Azure Pipelines, Bitbucket Pipelines, CircleCI, TeamCity, Argo CD |
| Test and work management | Jira, Xray, Zephyr Scale, TestRail, Azure Test Plans, qTest, Linear |
| Design and UI | Figma, Storybook, Zeplin, Penpot |
| API definitions | OpenAPI, Postman, WSDL, GraphQL, gRPC proto, Pact |
| Knowledge and requirements | Confluence, Notion, SharePoint, BPMN (Camunda) |
| Device and browser clouds | BrowserStack, Sauce Labs, LambdaTest, AWS Device Farm |
| Telco | SMPP gateways, USSD aggregators, Twilio, Infobip, Africa's Talking, GSM modem banks |
| Notifications and incidents | Slack, Microsoft Teams, email, PagerDuty, Opsgenie, webhooks |
| Observability | OpenTelemetry, Datadog, Grafana, New Relic, Splunk, Elastic |
| ITSM | ServiceNow, Jira Service Management |
| Identity and secrets | Okta, Microsoft Entra ID, Google, HashiCorp Vault, AWS Secrets Manager, Azure Key Vault |
| AI ecosystem | MCP server and client, Claude, OpenAI-compatible and self-hosted models |
| Files and exports | Excel (.xlsx), CSV, Gherkin, PDF, HTML, JUnit XML, Allure |

## Figma

Uses the Figma REST API (files, nodes, image renders, variables, Dev Resources) and webhooks
(`FILE_UPDATE`, `FILE_VERSION_UPDATE`, `LIBRARY_PUBLISH`).

1. **Tests from prototypes.** The Planner reads prototype connections (frame A → button → frame B) and drafts web or mobile flows before the feature is built.
2. **Visual conformance.** Frames are rendered and compared with runtime screenshots of the matching screen. A pixel diff catches drift; an AI judge ignores acceptable differences such as real data instead of placeholders.
3. **Design-token checks.** Figma variables (colours, spacing, type) are compared with the computed CSS of the built page.
4. **Fingerprints before code exists.** Layer and component names seed element fingerprints, which also strengthen self-healing.
5. **Design-change impact.** A new design version lists the affected flows and can run visual checks on staging.
6. **Links back.** Test results attach to frames as Dev Resources, so designers see status in Dev Mode.

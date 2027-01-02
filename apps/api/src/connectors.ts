/**
 * The API's connector outbox (ADR 0029): one worker that delivers every queued write to an outside service, such as
 * GitHub commit statuses (ADR 0032), Jira defects (ADR 0033), Slack and Teams messages (ADR 0051) and TestRail, Zephyr Scale and Xray results (ADR 0053, ADR 0054, ADR 0055). Connectors read secrets by name from the API's
 * secret store (CW_SECRETS_DIR) when they deliver, so no secret value is kept in the database.
 */
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConnectorRegistry, Outbox, PostgresOutboxStore, type Connector, type NewOutboxEntry, type OutboxEntry } from '@chainwright/connector-sdk';
import type { SecretProvider } from '@chainwright/engine';
import { githubConnector } from '@chainwright/github';
import { azureReposConnector } from '@chainwright/azure-repos';
import { bitbucketConnector } from '@chainwright/bitbucket';
import { gitlabConnector } from '@chainwright/gitlab';
import { jiraConnector } from '@chainwright/jira';
import { slackConnector } from '@chainwright/slack';
import { teamsConnector } from '@chainwright/teams';
import { testRailConnector } from '@chainwright/testrail';
import { xrayConnector } from '@chainwright/xray';
import { zephyrConnector } from '@chainwright/zephyr';
import type { ApiConfig } from './config.js';
import type { Db } from './db/database.js';
import { API_CONFIG, DATABASE } from './injection.js';
import { RepositorySync } from './projects/repository.js';
import { SECRET_PROVIDER } from './runs/executor.js';

const POLL_MS = 2_000;

@Injectable()
export class ConnectorOutbox implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ConnectorOutbox');
  readonly registry = new ConnectorRegistry([jiraConnector(), slackConnector(), teamsConnector(), testRailConnector(), zephyrConnector(), xrayConnector()]);
  private readonly outbox: Outbox;
  private poller: { stop(): Promise<void> } | undefined;

  constructor(
    @Inject(DATABASE) db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(SECRET_PROVIDER) secrets: SecretProvider,
    @Inject(RepositorySync) private readonly repos: RepositorySync,
  ) {
    this.outbox = new Outbox({
      store: new PostgresOutboxStore(db),
      connectors: this.registry,
      context: () => ({
        settings: {},
        secret: async (name) => (await secrets.resolve([name]))[name],
        log: (message) => this.logger.log(message),
      }),
    });
  }

  /** How often the worker delivers, and other services look for work to queue. */
  get pollMs(): number {
    return this.config.checksPollMs ?? POLL_MS;
  }

  onApplicationBootstrap(): void {
    for (const [provider, on, name] of [['github', this.config.github, 'GitHub'], ['gitlab', this.config.gitlab, 'GitLab'], ['bitbucket', this.config.bitbucket, 'Bitbucket'], ['azure-repos', this.config.azureDevOps, 'Azure DevOps']] as const) {
      if (!on) continue;
      try {
        this.gitHost(provider);
      } catch (err) {
        this.logger.warn(`${name} writes cannot be delivered: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.poller = this.outbox.poll(this.pollMs, (err) => this.logger.warn(`Delivering outbox entries failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  async onModuleDestroy(): Promise<void> {
    await this.poller?.stop();
  }

  /**
   * A Git host's connector (ADR 0072), registered the first time it is needed. Throws a plain 409 when the API is not
   * connected to that host.
   */
  gitHost(provider: string): Connector {
    const known = this.registry.get(provider);
    if (known) return known;
    this.repos.host(provider);
    const c =
      provider === 'gitlab'
        ? gitlabConnector(this.repos.gitLab())
        : provider === 'bitbucket'
          ? bitbucketConnector(this.repos.bitbucket())
          : provider === 'azure-repos'
            ? azureReposConnector(this.repos.azureRepos())
            : githubConnector(this.repos.github());
    this.registry.register(c);
    return c;
  }

  enqueue(entry: NewOutboxEntry): Promise<{ entry: OutboxEntry; created: boolean }> {
    return this.outbox.enqueue(entry);
  }

  find(connector: string, idempotencyKey: string): Promise<OutboxEntry | undefined> {
    return this.outbox.find(connector, idempotencyKey);
  }
}

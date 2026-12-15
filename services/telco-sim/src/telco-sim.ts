/** Telco Sim as one object: the inbox, the SMPP server and the HTTP server (ADR 0045). */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHttpServer } from './http.js';
import { Inbox } from './inbox.js';
import { SmppServer } from './smpp-server.js';

export interface TelcoSimOptions {
  /** The bearer token for the HTTP API. */
  token: string;
  /** The system id and password SMPP binds must give. */
  smpp: { systemId: string; password: string };
  /** How many messages to keep (default 10,000). */
  maxMessages?: number;
  clock?: () => number;
}

export interface ListenOptions {
  host: string;
  httpPort: number;
  smppPort: number;
}

export class TelcoSim {
  readonly inbox: Inbox;
  readonly smpp: SmppServer;
  readonly http: Server;

  constructor(options: TelcoSimOptions) {
    this.inbox = new Inbox(options.maxMessages, options.clock);
    this.smpp = new SmppServer({ inbox: this.inbox, ...options.smpp, ...(options.clock ? { clock: options.clock } : {}) });
    this.http = createHttpServer({ inbox: this.inbox, token: options.token });
  }

  /** Starts both servers; resolves with the ports they listen on (useful with port 0). */
  async listen(o: ListenOptions): Promise<{ httpPort: number; smppPort: number }> {
    const smppPort = await this.smpp.listen(o.smppPort, o.host);
    const httpPort = await new Promise<number>((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(o.httpPort, o.host, () => {
        this.http.off('error', reject);
        resolve((this.http.address() as AddressInfo).port);
      });
    });
    return { httpPort, smppPort };
  }

  async close(): Promise<void> {
    await this.smpp.close();
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }
}

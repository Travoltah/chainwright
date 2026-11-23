import type { Channel } from '@chainwright/flow-schema';
import { HttpAdapter } from './http.js';
import type { ChannelAdapter } from './types.js';

/** Maps each channel to the adapter that drives it. */
export class AdapterRegistry {
  private readonly adapters = new Map<Channel, ChannelAdapter>();

  register(adapter: ChannelAdapter): this {
    this.adapters.set(adapter.channel, adapter);
    return this;
  }

  get(channel: Channel): ChannelAdapter | undefined {
    return this.adapters.get(channel);
  }

  channels(): Channel[] {
    return [...this.adapters.keys()];
  }
}

/** Adapters available in this build. Others arrive per the roadmap (docs/roadmap.md). */
export function createDefaultAdapters(): AdapterRegistry {
  return new AdapterRegistry().register(new HttpAdapter());
}

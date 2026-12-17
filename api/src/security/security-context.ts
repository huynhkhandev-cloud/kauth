import { Injectable } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';

@Injectable()
export class SecurityContext {
  private readonly storage = new AsyncLocalStorage<{ versions: Map<string, number>; clients: Map<string, number>; requestId?: string }>();
  run<T>(work: () => T, requestId?: string): T { return this.storage.run({ versions: new Map(), clients: new Map(), requestId }, work); }
  requestId(): string | undefined { return this.storage.getStore()?.requestId; }
  remember(userId: string, version: number): boolean {
    const store = this.storage.getStore()?.versions;
    const previous = store?.get(userId);
    if (previous !== undefined && previous !== version) return false;
    store?.set(userId, version);
    return true;
  }
  version(userId: string): number | undefined { return this.storage.getStore()?.versions.get(userId); }

  rememberClient(clientId: string, version: number): boolean {
    const clients = this.storage.getStore()?.clients;
    const previous = clients?.get(clientId);
    if (previous !== undefined && previous !== version) return false;
    clients?.set(clientId, version);
    return true;
  }
  clientVersion(clientId: string): number | undefined { return this.storage.getStore()?.clients.get(clientId); }
}

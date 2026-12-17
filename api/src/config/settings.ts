import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Environment } from './environment.js';

@Injectable()
export class Settings {
  constructor(private readonly config: ConfigService<Environment, true>) {}

  get<K extends keyof Environment>(key: K): Environment[K] {
    return this.config.get(key, { infer: true });
  }

  get secure(): boolean { return this.get('KSSO_PUBLIC_ORIGIN').startsWith('https://'); }
  get origin(): string { return this.get('KSSO_PUBLIC_ORIGIN'); }
  get issuer(): string { return this.get('KSSO_ISSUER'); }
  get googleRedirectUri(): string { return `${this.origin}/api/v1/auth/google/callback`; }
  get enterpriseIdpRedirectUri(): string { return `${this.origin}/api/v1/auth/enterprise/callback`; }
  get portalRedirectUri(): string { return `${this.origin}/api/v1/portal/auth/callback`; }

  cookie(name: string, root = true): string {
    return `${this.secure ? (root ? '__Host-' : '__Secure-') : ''}k_sso_${name}`;
  }
}

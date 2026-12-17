import { Injectable } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { ApiError } from './errors.js';

@Injectable()
export class OpenApiService {
  private document?: OpenAPIObject;
  set(document: OpenAPIObject): void { this.document = document; }
  get(): OpenAPIObject {
    if (!this.document) throw new ApiError('unavailable', 'API documentation is not ready.', 503);
    return this.document;
  }
}

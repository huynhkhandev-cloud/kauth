import { applyDecorators } from '@nestjs/common';
import { ApiBody, ApiQuery, type SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';

export const ApiInput = (schema: z.ZodType): MethodDecorator => ApiBody({ schema: z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as SchemaObject });
export const ApiPagination = () => applyDecorators(
  ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } }),
  ApiQuery({ name: 'cursor', required: false, description: 'Use the nextCursor returned with the same filters.', type: String }),
);
export const emptyBody = z.object({}).strict();
export const roleSchema = z.enum([
  'user',
  'support',
  'client_admin',
  'security_admin',
  'super_admin',
  'finance_reviewer',
  'finance_approver',
  'finance_operator',
  'marketing_admin',
  'settings_admin',
]);

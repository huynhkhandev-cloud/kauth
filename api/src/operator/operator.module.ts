import { Module } from '@nestjs/common';
import { ConfigurationModule } from '../config/configuration.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { SecurityModule } from '../security/security.module.js';
import { UsersService } from '../users/users.service.js';
import { PasswordService } from '../credentials/password.service.js';
import { SessionsService } from '../portal/sessions.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ClientsService } from '../clients/clients.service.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { OperatorService } from './operator.service.js';
import { IdentityImportService } from './identity-import.service.js';
import { ReencryptionService } from './reencryption.service.js';
import { RestoreService } from './restore.service.js';
import { PortalRotationService } from './portal-rotation.service.js';

// No HTTP server, OIDC provider, mail transport, or background mail worker is created by this module.
@Module({ imports: [ConfigurationModule, DatabaseModule, SecurityModule], providers: [UsersService, PasswordService, SessionsService, AuthorizationService, ClientsService, RevocationService, OutboxService, OperatorService, IdentityImportService, ReencryptionService, RestoreService, PortalRotationService] })
export class OperatorModule {}

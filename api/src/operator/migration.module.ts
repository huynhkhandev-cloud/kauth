import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ENV_FILE, parseDatabaseEnvironment } from '../config/environment.js';
import { DatabaseModule } from '../database/database.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ENV_FILE, validate: parseDatabaseEnvironment, cache: true }),
    DatabaseModule,
  ],
})
export class MigrationModule {}

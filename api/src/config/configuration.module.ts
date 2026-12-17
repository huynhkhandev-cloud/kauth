import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ENV_FILE, parseEnvironment } from './environment.js';
import { Settings } from './settings.js';

@Global()
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: ENV_FILE, validate: parseEnvironment, cache: true })],
  providers: [Settings],
  exports: [Settings],
})
export class ConfigurationModule {}

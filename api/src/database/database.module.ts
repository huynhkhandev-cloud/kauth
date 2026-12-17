import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MongooseModule, type MongooseModuleOptions } from '@nestjs/mongoose';
import { MongoInvalidArgumentError, MongoMissingCredentialsError, MongoParseError, MongoServerError } from 'mongodb';
import type { Connection } from 'mongoose';
import { mongoConnectionSource, type DatabaseEnvironment } from '../config/environment.js';
import { StartupError } from '../common/startup-error.js';
import { Database } from './database.service.js';

function connectionOptions(config: ConfigService<DatabaseEnvironment, true>): MongooseModuleOptions {
  let connection: Connection | undefined;
  return {
    ...mongoConnectionSource(config.get('MONGODB_URI', { infer: true })),
    dbName: config.get('MONGODB_NAME', { infer: true }),
    maxPoolSize: config.get('MONGODB_MAX_POOL_SIZE', { infer: true }),
    ...(config.get('MONGODB_USERNAME', { infer: true }) ? { auth: {
      username: config.get('MONGODB_USERNAME', { infer: true }), password: config.get('MONGODB_PASSWORD', { infer: true }),
    } } : {}),
    autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000, waitQueueTimeoutMS: 5000, socketTimeoutMS: 15000, retryWrites: true,
    readPreference: 'primary', directConnection: false,
    retryAttempts: 1, writeConcern: { w: 'majority' },
    onConnectionCreate: (opening) => { connection = opening; },
    connectionErrorFactory: (error: unknown) => {
      if (error instanceof MongoMissingCredentialsError || (error instanceof MongoServerError && (error.code === 18 || error.codeName === 'AuthenticationFailed'))) {
        return new StartupError('mongodb_authentication_failed', 'Could not authenticate to MongoDB. Check the configured credentials, authSource and authentication mechanism.');
      }
      // Mongoose assigns its client after parsing driver options and before connecting.
      if ((connection && !connection.getClient()) || error instanceof MongoParseError || error instanceof MongoInvalidArgumentError) {
        return new StartupError('invalid_configuration', 'The MongoDB driver rejected its connection settings. Check MONGODB_URI and the configured driver options.');
      }
      return new StartupError('mongodb_connection_failed', 'Could not connect to MongoDB. Check the configured URI, credentials, TLS and network access.');
    },
  };
}

@Global()
@Module({
  imports: [MongooseModule.forRootAsync({ inject: [ConfigService], useFactory: connectionOptions })],
  providers: [Database], exports: [Database, MongooseModule],
})
export class DatabaseModule {}

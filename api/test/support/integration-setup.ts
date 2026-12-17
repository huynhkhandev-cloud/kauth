import 'reflect-metadata';
import { testDatabaseTarget } from './database-target.js';

// Missing opt-in is a failing suite, not a skipped or apparently green suite.
testDatabaseTarget(process.env);

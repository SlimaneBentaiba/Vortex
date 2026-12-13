import { createInMemoryRepository } from '../../worker/src/memory/repositories/in-memory.js';
import { runServiceSuite } from './service-suite.mjs';

runServiceSuite('in-memory repo', () => createInMemoryRepository());

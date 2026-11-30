import { createHash, randomUUID } from 'node:crypto';
import { type Clock, type ContentHasher, type IdGenerator } from '../../application/ports/system.js';

export const systemClock: Clock = { now: () => new Date() };

export const uuidGenerator: IdGenerator = { next: () => randomUUID() };

export const sha256Hasher: ContentHasher = {
  hash: (content) => createHash('sha256').update(content, 'utf8').digest('hex'),
};

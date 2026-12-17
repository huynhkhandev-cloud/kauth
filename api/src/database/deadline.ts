/** Retained records remain visible until their cleanup deadline on the primary. */
export const retained = { purgeAt: { $type: 'date' as const }, $expr: { $gt: ['$purgeAt', '$$NOW'] } };

/** Match a stored BSON deadline at the time MongoDB executes the operation. */
export function unexpired(original?: Date) {
  const live = { $gt: ['$expiresAt', '$$NOW'] };
  return {
    expiresAt: { $type: 'date' as const },
    $expr: original === undefined ? live : { $and: [live, { $gt: [original, '$$NOW'] }] },
  };
}

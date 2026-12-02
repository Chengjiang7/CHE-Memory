/** Host-side issuer: accepted contexts cannot be forged by copying user JSON. */
export function createMemoryTrust() {
  const issued = new WeakMap();
  return Object.freeze({
    /** Call from a trusted Host adapter after it verifies caller, grant and scope. */
    issue(context, privileges = {}) {
      const value = Object.freeze({ ...context });
      issued.set(value, Object.freeze({
        scopes: new Set(privileges.scopes ?? [context.authorizedScope.memoryScopeId]),
        admin: privileges.admin === true,
      readOnly: privileges.readOnly === true,
        // R3.1: read is implicit; compute/publish must be granted explicitly (T02). promote = world promotion authority.
        purposes: new Set(['read', ...(privileges.purposes ?? [])]),
        promote: privileges.promote === true,
      }));
      return value;
    },
    verify(context) { return issued.get(context); },
  });
}

export function checkedOperation(trust, execution, scope, action, requireAdmin = false) {
  const privilege = trust.verify(execution);
  if (!privilege || (requireAdmin && !privilege.admin) || (privilege.readOnly && ['ingest', 'apply'].includes(action)) || !execution?.grantRef) {
    throw Object.assign(new Error(`${action}: unverified operation context/grant`), {
      name: 'MemoryDomainError', code: 'AUTHORITY_REJECTED', phase: action,
    });
  }
  if (execution.subjectId !== execution.authorizedScope.subjectId ||
      (scope && (scope.subjectId !== execution.subjectId ||
      !privilege.scopes.has(scope.memoryScopeId) ||
      !scope.readGrantIds.includes(execution.grantRef) ||
      scope.policyVersion !== execution.authorizedScope.policyVersion))) {
    throw Object.assign(new Error(`${action}: subject, scope or policy mismatch`), {
      name: 'MemoryDomainError', code: 'SCOPE_MISMATCH', phase: action,
    });
  }
  return privilege;
}

/** Exactly mirrors W1 packages/memory-policy/src/admission.ts. */
export function canonicalSourceId(identity) {
  return 'che-source:' + JSON.stringify([
    identity.sourceSystem, identity.sourceNamespaceId, identity.sourcePartitionId, identity.sourceKey,
  ]);
}

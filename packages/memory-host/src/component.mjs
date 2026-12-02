// [V6 ARCH-NOTE] CHE Kernel Host 适配器的现状：直接创建 FileStore，暴露 ingest/apply/recall/open，并按 Host 配置构造可信执行。
// productProfilePath 显式选择正式单主体 V6 Host；原多调用者端口保留为通用存储适配器，不冒充完整产品。
import { openFileMemory } from '../../memory-filestore/src/file-store.mjs';
import {createProductComponent} from './product-component.mjs';
import { createMemoryTrust } from '../../memory-filestore/src/trust.mjs';

/** Invoked only by the trusted CHE Kernel after target-specific Grant/Binding enforcement.
 * Host configuration, not caller parameters, owns the caller->scope authorization map.
 */
export const componentFactory={
  async create(context) {
    const c=context.configuration;
    if(c?.productProfilePath!==undefined)return createProductComponent(context);
    if(!c?.dataRoot || !c?.subjectId || !c?.memoryScopeId ||
        !Number.isInteger(c.policyVersion) || !c?.authorizedCallers ||
        typeof c.authorizedCallers!=='object')
      throw new Error('MEMORY_HOST_CONFIG: dataRoot, subjectId, memoryScopeId, policyVersion, authorizedCallers required');
    const trust=createMemoryTrust();
    let memory;
    function executionFor(request,operation) {
      const caller=request.caller?.instanceId;
      const grant=Object.hasOwn(c.authorizedCallers,caller)?c.authorizedCallers[caller]:undefined;
      if(!grant || !grant.grantRef || !Array.isArray(grant.scopeIds) ||
          !grant.scopeIds.includes(c.memoryScopeId))
        throw Object.assign(new Error(`Memory caller ${caller} has no configured grant`),
          {code:'AUTHORITY_REJECTED',phase:`memory.${operation}`});
      const scope={subjectId:c.subjectId,readGrantIds:[grant.grantRef],
        computeDestinations:c.computeDestinations??[],publishAudiences:[],
        policyVersion:c.policyVersion,memoryScopeId:c.memoryScopeId};
      return trust.issue({caller:request.caller,invocationId:request.id,
        correlationId:request.correlationId,subjectId:c.subjectId,authorizedScope:scope,
        grantRef:grant.grantRef,deliveryPurpose:{kind:'read',destinationId:caller}},
        {scopes:grant.scopeIds});
    }
    async function run(operation,request) {
      try {
        const execution=executionFor(request,operation);
        const input=request.parameters?.request;
        if(!input || typeof input!=='object')throw Object.assign(new Error('memory request parameter required'),
          {code:'ADMISSION_REJECTED',phase:`memory.${operation}`});
        const value=await memory.port[operation](input,execution);
        return {invocationId:request.id,status:'succeeded',value};
      } catch(error) {
        return {invocationId:request.id,status:'failed',error:{
          code:error.code??'FILESTORE_IO_ERROR',phase:error.phase??`memory.${operation}`,
          message:error.message,componentId:context.instanceId,operationId:request.id,
          ...(error.cause?{cause:String(error.cause)}:{})}};
      }
    }
    return {
      async start(){
        memory=await openFileMemory({trust,instanceId:context.instanceId,
          dataRoot:c.dataRoot,anchorPath:c.anchorPath,recoverStaleLock:c.recoverStaleLock===true,
          strictPredicates:c.strictPredicates===true});
        // Only the configured Host creates this private administrative identity.
        const s={subjectId:c.subjectId,readGrantIds:['host:internal-owner'],
          computeDestinations:[],publishAudiences:[],policyVersion:c.policyVersion,
          memoryScopeId:c.memoryScopeId};
        const admin=trust.issue({caller:{instanceId:context.instanceId,portId:'internal-owner'},
          subjectId:c.subjectId,authorizedScope:s,grantRef:'host:internal-owner',
          invocationId:'bootstrap',correlationId:'bootstrap',
          deliveryPurpose:{kind:'read',destinationId:context.instanceId}},
          {scopes:[c.memoryScopeId],admin:true});
        for(const definition of c.initialDefinitions??[])await memory.admin.registerDefinition(definition,admin);
        for(const activation of c.initialActivations??[])await memory.admin.activateDefinition(activation,admin);
      },
      async stop(){if(memory)await memory.close();},
      ports(){return {
        ingest:{execute:request=>run('ingest',request)},
        apply:{execute:request=>run('apply',request)},
        recall:{invoke:request=>run('recall',request)},
        open:{invoke:request=>run('open',request)},
      };},
    };
  }
};

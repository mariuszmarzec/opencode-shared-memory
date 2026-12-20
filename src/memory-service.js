import { createHash, randomUUID } from "node:crypto"
import { createRecord, createConflict, parseRecord, parseConflict, recordRelativePath, serializeRecord, serializeConflict, temporaryExpiry, normalizeSubjectKey } from "./utils/records.js"
import { renderGlobalIndex, renderProjectIndex } from "./context/index-renderer.js"

export class MemoryService {
 constructor({storage,search,options,logger=()=>{}}){this.storage=storage;this.searchProvider=search;this.options=options;this.logger=logger;this.projectLocks=new Map()}
 async initialize(){await this.storage.ensure();await this.storage.ensureDirectory?.("projects");await this.storage.ensureDirectory?.("global");await this.recoverTransactions();await this.searchProvider.initialize?.(this.storage);await this.cleanupExpired();await this.rebuildAllProjectIndexes();await this.rebuildGlobalIndex()}
 async saveExtraction({project,extraction,createdAt=new Date()}){if(!project?.key)throw new Error("Project identity is required to save memory");if(!extraction||typeof extraction!=="object")return{saved:false,files:[],committed:true};return this.withProjectLock(project.key,()=>this.storage.withLock("project-"+project.key,async()=>{
  const files=[],indexed=[],persist=async(r)=>{const saved=await this.upsertRecord(r);if(saved.changed){files.push(saved.file);indexed.push(saved.record)}}
  for(const d of extraction.decisions||[]){if(!d.title||!d.decision)continue;const status="proposed",body=["## Decision\n"+d.decision,d.rationale?"## Rationale\n"+d.rationale:"","## Change policy\nAn accepted decision changes only through explicit memory.resolve_conflict approval."].filter(Boolean).join("\n\n"),identity=[project.key,normalizeSubjectKey(d.subjectKey)||"",d.title.trim().toLowerCase(),d.decision.trim().toLowerCase()].join("\n"),id="decision-"+createHash("sha256").update(identity).digest("hex").slice(0,20);await persist(createRecord({id,type:"decision",project:project.name,projectKey:project.key,title:d.title,status,body,tags:d.tags,subjectKey:d.subjectKey,createdAt,expiresAt:temporaryExpiry("decision",createdAt,this.options.retention,status)}))}
  for(const c of extraction.constraints||[])if(c.title&&c.detail)await persist(createRecord({type:"constraint",project:project.name,projectKey:project.key,title:c.title,status:"observed",body:c.detail,tags:c.tags,createdAt}))
  for(const d of extraction.discoveries||[])if(d.title&&d.detail)await persist(createRecord({type:"discovery",project:project.name,projectKey:project.key,title:d.title,status:"observed",body:d.detail,tags:d.tags,createdAt,expiresAt:temporaryExpiry("discovery",createdAt,this.options.retention)}))
  for(const u of extraction.unresolved||[])if(u.title&&u.detail)await persist(createRecord({type:"unresolved",project:project.name,projectKey:project.key,title:u.title,status:"open",body:u.detail,tags:u.tags,createdAt,expiresAt:temporaryExpiry("unresolved",createdAt,this.options.retention)}))
  for(const r of extraction.rejectedApproaches||[])if(r.title&&r.detail)await persist(createRecord({type:"discovery",project:project.name,projectKey:project.key,title:"Rejected approach: "+r.title,status:"rejected",body:r.detail,tags:[...(r.tags||[]),"rejected-approach"],createdAt,expiresAt:temporaryExpiry("discovery",createdAt,this.options.retention)}))
  if(extraction.summary){const id="session-"+createHash("sha256").update(project.key+"\n"+extraction.summary).digest("hex").slice(0,20);await persist(createRecord({id,type:"session_summary",project:project.name,projectKey:project.key,title:"Session summary: "+extraction.summary.slice(0,80),status:"captured",body:extraction.summary.slice(0,4500),tags:["session","summary"],createdAt,expiresAt:temporaryExpiry("session_summary",createdAt,this.options.retention)}))}
  if(files.length)await this.safeIndex(indexed,project);return{saved:!!files.length,files,records:indexed.length,committed:true,reason:files.length?undefined:"no-new-or-updated-records"}
 }))}

 async upsertRecord(record){const file=recordRelativePath(record),content=await this.storage.read(file);if(content){const previous=parseRecord(content,file);if(record.type==="decision"&&["accepted","superseded","rejected"].includes(previous?.status))return{changed:false,file,record:previous,preserved:true};if(previous?.createdAt)record.created_at=previous.createdAt.toISOString();const next=serializeRecord(record);if(next===content)return{changed:false,file,record:previous};await this.storage.write(file,next);return{changed:true,file,record:parseRecord(next,file)}}const next=serializeRecord(record);await this.storage.write(file,next);return{changed:true,file,record:parseRecord(next,file)}}
 async listRecords(key){const roots=key?["projects/"+key,"global"]:["projects","global"],out=[];for(const root of roots)for(const file of await this.storage.list(root)){if(!file.endsWith(".md")||file.endsWith("/INDEX.md"))continue;const r=parseRecord(await this.storage.read(file),file);if(!r||r.visibility!=="shared"||(key&&r.projectKey!=="global"&&r.projectKey!==key)||(r.expiresAt&&r.expiresAt<=new Date()))continue;out.push(r)}return out}
 async listConflicts(key,{status="open"}={}){const roots=key?["projects/"+key,"global"]:["projects","global"],out=[];for(const root of roots)for(const file of await this.storage.list(root)){if(!file.endsWith(".json")||!file.includes("/conflicts/"))continue;const c=parseConflict(await this.storage.read(file));if(!c||(key&&c.project_key!=="global"&&c.project_key!==key)||(status&&c.status!==status))continue;out.push(c)}return out.sort((a,b)=>a.created_at.localeCompare(b.created_at))}
 async detectAndPersistConflicts(key){return this.withProjectLock(key,()=>this.storage.withLock("project-"+key,async()=>{
  const records=await this.listRecords(key),accepted=records.filter(r=>r.type==="decision"&&r.status==="accepted"&&r.subjectKey),proposals=records.filter(r=>r.type==="decision"&&r.status==="proposed"&&r.subjectKey),all=await this.listConflicts(key,{status:null}),out=[]
  for(const p of proposals)for(const a of accepted.filter(d=>d.subjectKey===p.subjectKey&&(d.projectKey===p.projectKey||d.projectKey==="global"))){const result=classifyDecisionPair(a,p);if(result.kind==="compatible")continue;const id="conflict-"+createHash("sha256").update(a.id+":"+p.id).digest("hex").slice(0,16),prev=all.find(c=>c.id===id);if(prev?.status==="dismissed"||prev?.status==="resolved")continue;if(prev){out.push(prev);continue}const c=createConflict({id,classification:result.kind,acceptedDecisionId:a.id,proposedDecisionId:p.id,projectKey:a.projectKey==="global"?key:key,scope:a.projectKey==="global"?"project_with_global":"project",subjectKey:p.subjectKey,explanation:result.explanation});await this.storage.write(conflictPath(c.project_key,id),serializeConflict(c));out.push(c)}
  return out
 }))}

 async read(id,key=null){if(!/^[a-z0-9][a-z0-9._-]{1,159}$/i.test(String(id||"")))throw new Error("Invalid memory record ID");const roots=key?["projects/"+key,"global"]:["projects","global"];for(const root of roots)for(const file of await this.storage.list(root)){if(!file.endsWith("/"+id+".md")&&file!==id+".md")continue;const content=await this.storage.read(file),r=content?parseRecord(content,file):null;if(!r||r.visibility!=="shared"||(key&&r.projectKey!=="global"&&r.projectKey!==key)||(r.expiresAt&&r.expiresAt.getTime()<=Date.now()))continue;return{...r,content}}return null}
 async readConflict(id,key){const c=(await this.listConflicts(key,{status:null})).find(x=>x.id===id);if(!c)return null;return{...c,accepted:await this.read(c.accepted_decision_id,key),proposed:await this.read(c.proposed_decision_id,key)}}
 async resolveConflict({conflictId,action,expectedVersion,evidence,reason},key){
  if(!["kept_existing","proposal_approved","dismissed_false_positive"].includes(action))throw new Error("Unsupported conflict resolution action")
  if(!evidence||String(evidence).trim().length<8)throw new Error("Explicit user resolution evidence is required")
  const initial=await this.readConflict(conflictId,key);if(!initial)throw new Error("Conflict not found")
  const lockKey=initial.project_key
  return this.withProjectLock(lockKey,()=>this.storage.withLock("project-"+lockKey,async()=>{
   const c=await this.readConflict(conflictId,key);if(!c)throw new Error("Conflict not found")
   if(c.status!=="open"||c.version!==Number(expectedVersion))return{resolved:false,stale:true,conflict:c}
   const old=c.accepted,next=c.proposed;if(!old||!next)throw new Error("Conflict linked records are unavailable")
   const now=new Date().toISOString(),resolved=createConflict({...conflictInput(c),status:action==="dismissed_false_positive"?"dismissed":"resolved",updatedAt:now,resolvedAt:now,version:c.version+1,dismissalReason:reason||null,resolution:{action,timestamp:now,evidence}}),ops=[]
   if(action==="kept_existing")ops.push({path:next.path,content:serializeRecord(rawRecord(next,{status:"rejected"}))})
   if(action==="proposal_approved"){const peers=(await this.listRecords(key)).filter(r=>r.type==="decision"&&r.status==="accepted"&&r.subjectKey===old.subjectKey&&r.id!==old.id);if(peers.length)return{resolved:false,stale:true,conflict:c};ops.push({path:old.path,content:serializeRecord(rawRecord(old,{status:"superseded",supersededBy:next.id}))},{path:next.path,content:serializeRecord(rawRecord(next,{status:"accepted",supersedes:old.id,approvalEvidence:{action,targetId:conflictId,timestamp:now,rationale:evidence}}))})}
   ops.push({path:conflictPath(c.project_key,conflictId),content:serializeConflict(resolved)})
   await this.applyJournaledOperations(lockKey,conflictId,expectedVersion,ops)
   await this.safeIndex(ops.filter(o=>o.path.endsWith(".md")).map(o=>o.path),{key,name:old.project})
   return{resolved:true,conflict:resolved}
  }))
 }
 async applyJournaledOperations(lockKey,id,version,ops){
  const file=".transactions/"+randomUUID()+".json",current=parseConflict(await this.storage.read(conflictPath(lockKey,id)))
  if(!current||current.status!=="open"||current.version!==Number(version))throw new Error("Conflict changed before commit; re-read required")
  await this.storage.write(file,JSON.stringify({schema_version:1,state:"prepared",project_key:lockKey,conflict_id:id,operations:ops}))
  for(const op of ops)await this.storage.write(op.path,op.content)
  await this.storage.remove(file)
 }
 async recoverTransactions(){
  for(const file of await this.storage.list(".transactions")){
   if(!file.endsWith(".json"))continue
   try{const j=JSON.parse(await this.storage.read(file));if(j.schema_version!==1||j.state!=="prepared"||!Array.isArray(j.operations)||!j.conflict_id)continue
    for(const op of j.operations)await this.storage.write(op.path,op.content)
    await this.storage.remove(file)
   }catch(e){this.logger("error","Could not recover prepared journal",{file,message:e.message});throw e}
  }
 }
 async safeIndex(items,project){try{const rows=typeof items[0]==="string"?await Promise.all(items.filter(p=>p.endsWith(".md")).map(async p=>parseRecord(await this.storage.read(p),p))):items;if(rows.length)await this.searchProvider.index?.(rows.filter(Boolean))}catch(e){this.logger("warn","Search index update failed; canonical Markdown committed",{message:e.message})}try{await this.rebuildProjectIndex(project.key,project.name)}catch(e){this.logger("warn","Project index projection failed",{message:e.message})}try{await this.rebuildGlobalIndex()}catch(e){this.logger("warn","Global index projection failed",{message:e.message})}}
 async search({query,projectKey,scope="project",limit}={}){await this.detectAndPersistConflicts(projectKey);const hits=await this.searchProvider.search({query,projectKey,scope,limit:limit||this.options.search.maxResults}),conflicts=await this.listConflicts(projectKey);for(const h of hits){const links=conflicts.filter(c=>c.status==="open"&&(c.accepted_decision_id===h.id||c.proposed_decision_id===h.id));if(links.length)h.conflicts=links.map(c=>({id:c.id,status:c.status,classification:c.classification,acceptedDecisionId:c.accepted_decision_id,proposedDecisionId:c.proposed_decision_id,explanation:c.explanation,subjectKey:c.subject_key,version:c.version}))}return hits}
 async readProjectIndex(key){return this.storage.read("projects/"+key+"/INDEX.md")}
 async cleanupExpired(now=new Date()){
  const files=[...await this.storage.list("projects"),...await this.storage.list("global")],removed=[],changed=new Map(),rescheduled=[]
  for(const file of files){if(!file.endsWith(".md")||file.endsWith("/INDEX.md"))continue;const content=await this.storage.read(file),r=content?parseRecord(content,file):null;if(!r)continue;const createdAt=r.createdAt||now,expiresAt=temporaryExpiry(r.type,createdAt,this.options.retention,r.status);if(expiresAt&&expiresAt<=now){await this.storage.remove(file);removed.push(r.id);if(r.projectKey!=="global")changed.set(r.projectKey,r.project);continue}
   const canonical=createRecord({id:r.id,type:r.type,project:r.project,projectKey:r.projectKey,title:r.title,status:r.status,visibility:r.visibility,body:r.body,tags:r.tags,subjectKey:r.subjectKey,supersedes:r.supersedes,supersededBy:r.supersededBy,approvalEvidence:r.approvalEvidence,createdAt,expiresAt})
   const next=serializeRecord(canonical);if(next!==content){await this.storage.write(file,next);rescheduled.push(file);if(r.projectKey!=="global")changed.set(r.projectKey,r.project)}
  }
  try{if(removed.length)await this.searchProvider.remove?.(removed)}catch(e){this.logger("warn","Search removal failed",{message:e.message})}
  for(const[k,n]of changed)try{await this.rebuildProjectIndex(k,n)}catch(e){this.logger("warn","Project index rebuild failed",{message:e.message})}
  try{await this.rebuildGlobalIndex()}catch(e){this.logger("warn","Global index rebuild failed",{message:e.message})}
  return{removed,rescheduled}
 }
 async rebuildProjectIndex(key,name=key){const content=await renderProjectIndex(this.storage,key,name,this.options.context.maxIndexChars);await this.storage.write("projects/"+key+"/INDEX.md",content);return content}
 async rebuildAllProjectIndexes(){const projects=new Map();for(const f of await this.storage.list("projects")){if(!f.endsWith(".md")||f.endsWith("/INDEX.md"))continue;const r=parseRecord(await this.storage.read(f),f);if(r&&r.projectKey!=="global")projects.set(r.projectKey,r.project)}for(const[k,n]of projects)await this.rebuildProjectIndex(k,n)}
 async rebuildGlobalIndex(){const content=await renderGlobalIndex(this.storage,3000);await this.storage.write("INDEX.md",content);return content}
 async withProjectLock(key,fn){const previous=this.projectLocks.get(key)||Promise.resolve();let release;const gate=new Promise(resolve=>{release=resolve});const queued=previous.then(()=>gate);this.projectLocks.set(key,queued);await previous;try{return await fn()}finally{release();if(this.projectLocks.get(key)===queued)this.projectLocks.delete(key)}}
}
export function classifyDecisionPair(a,b){const x=normalize(a.body),y=normalize(b.body);if(x===y)return{kind:"compatible",explanation:"The normalized claims are identical."};if(/\b(?:replace|switch|migrate|instead of|stop using|zamiast|zastąp|przejdź na|wycofaj)\b/i.test(y)||/\b(?:not|never|instead|rather than|stop|do not|don't|no longer|nie|zamiast|nigdy|przestań)\b/i.test(y))return{kind:"conflict",explanation:"Explicit replacement or negation language targets the same decision subject."};const aTokens=new Set(x.match(/[\p{L}\p{N}]+/gu)||[]),bTokens=new Set(y.match(/[\p{L}\p{N}]+/gu)||[]),ratio=[...aTokens].filter(w=>bTokens.has(w)&&w.length>3).length/Math.max(1,Math.min(aTokens.size,bTokens.size));if(ratio>=.45&&aTokens.size>2&&bTokens.size>2)return{kind:"possible_conflict",explanation:"Same subject and substantial claim overlap; contradiction is uncertain and requires user review."};return{kind:"compatible",explanation:"The proposal appears additive or materially distinct."}}
function normalize(v){return String(v||"").toLowerCase().replace(/^## (decision|rationale)[\s\S]*?\n/gm,"").replace(/[^\p{L}\p{N}]+/gu," ").trim()}
function conflictPath(k,id){return(k==="global"?"global":"projects/"+k)+"/conflicts/"+id+".json"}
function rawRecord(r,c={}){return{schema_version:2,id:r.id,type:r.type,project:r.project,project_key:r.projectKey,title:r.title,status:c.status||r.status,visibility:r.visibility,created_at:r.createdAt?.toISOString()||new Date().toISOString(),expires_at:c.status==="accepted"||c.status==="superseded"?null:r.expiresAt?.toISOString()||null,tags:r.tags,subject_key:r.subjectKey,supersedes:c.supersedes||r.supersedes,superseded_by:c.supersededBy||r.supersededBy,approval_evidence:c.approvalEvidence||r.approvalEvidence,body:r.body}}
function conflictInput(c){return{id:c.id,status:c.status,classification:c.classification,acceptedDecisionId:c.accepted_decision_id,proposedDecisionId:c.proposed_decision_id,projectKey:c.project_key,scope:c.scope,subjectKey:c.subject_key,explanation:c.explanation,createdAt:c.created_at,updatedAt:c.updated_at,resolvedAt:c.resolved_at,resolution:c.resolution,version:c.version,dismissalReason:c.dismissal_reason}}

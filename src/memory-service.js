import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { createRecord, createConflict, parseRecord, parseConflict, recordRelativePath, serializeRecord, serializeConflict, temporaryExpiry, normalizeSubjectKey } from "./utils/records.js"
import { renderGlobalIndex, renderProjectIndex } from "./context/index-renderer.js"

export class MemoryService {
  constructor({ storage, search, options, logger = () => {} }) { this.storage=storage; this.searchProvider=search; this.options=options; this.logger=logger; this.projectLocks=new Map() }
  async initialize() { await this.storage.ensure(); await this.storage.ensureDirectory?.("projects"); await this.storage.ensureDirectory?.("global"); await this.recoverTransactions(); await this.searchProvider.initialize?.(this.storage); await this.cleanupExpired(); await this.rebuildAllProjectIndexes(); await this.rebuildGlobalIndex() }
  async saveExtraction({ project, extraction, createdAt = new Date() }) {
    if (!project?.key) throw new Error("Project identity is required to save memory")
    if (!extraction || typeof extraction!=="object") return {saved:false,files:[],committed:true}
    return this.withProjectLock(project.key,async()=>{
      const files=[],indexed=[]
      const persist=async(r)=>{const saved=await this.upsertRecord(r);if(saved.changed){files.push(saved.file);indexed.push(saved.record)}}
      for(const d of extraction.decisions||[]){
        if(!d.title||!d.decision)continue
        const status="proposed"
        const body=["## Decision\n"+d.decision,d.rationale?"## Rationale\n"+d.rationale:"","## Change policy\nAn accepted decision changes only through explicit memory.resolve_conflict approval."].filter(Boolean).join("\n\n")
        const identity=[project.key,normalizeSubjectKey(d.subjectKey)||"",d.title.trim().toLowerCase(),d.decision.trim().toLowerCase()].join("\n")
        const id="decision-"+createHash("sha256").update(identity).digest("hex").slice(0,20)
        await persist(createRecord({id,type:"decision",project:project.name,projectKey:project.key,title:d.title,status,body,tags:d.tags,subjectKey:d.subjectKey,createdAt,expiresAt:temporaryExpiry("decision",createdAt,this.options.retention,status)}))
      }
      for(const c of extraction.constraints||[])if(c.title&&c.detail)await persist(createRecord({type:"constraint",project:project.name,projectKey:project.key,title:c.title,status:"observed",body:c.detail,tags:c.tags,createdAt}))
      for(const d of extraction.discoveries||[])if(d.title&&d.detail)await persist(createRecord({type:"discovery",project:project.name,projectKey:project.key,title:d.title,status:"observed",body:d.detail,tags:d.tags,createdAt,expiresAt:temporaryExpiry("discovery",createdAt,this.options.retention)}))
      for(const u of extraction.unresolved||[])if(u.title&&u.detail)await persist(createRecord({type:"unresolved",project:project.name,projectKey:project.key,title:u.title,status:"open",body:u.detail,tags:u.tags,createdAt,expiresAt:temporaryExpiry("unresolved",createdAt,this.options.retention)}))
      for(const r of extraction.rejectedApproaches||[])if(r.title&&r.detail)await persist(createRecord({type:"discovery",project:project.name,projectKey:project.key,title:"Rejected approach: "+r.title,status:"rejected",body:r.detail,tags:[...(r.tags||[]),"rejected-approach"],createdAt,expiresAt:temporaryExpiry("discovery",createdAt,this.options.retention)}))
      if(extraction.summary){const id="session-"+createHash("sha256").update(project.key+"\n"+extraction.summary).digest("hex").slice(0,20);await persist(createRecord({id,type:"session_summary",project:project.name,projectKey:project.key,title:"Session summary: "+extraction.summary.slice(0,80),status:"captured",body:extraction.summary.slice(0,4500),tags:["session","summary"],createdAt,expiresAt:temporaryExpiry("session_summary",createdAt,this.options.retention)}))}
      if(files.length)await this.safeIndex(indexed,project)
      return {saved:Boolean(files.length),files,records:indexed.length,committed:true,reason:files.length?undefined:"no-new-or-updated-records"}
    })
  }
  async upsertRecord(record){
    const file=recordRelativePath(record),content=await this.storage.read(file)
    if(content){const previous=parseRecord(content,file);if(record.type==="decision"&&["accepted","superseded","rejected"].includes(previous?.status))return{changed:false,file,record:previous,preserved:true};if(previous?.createdAt)record.created_at=previous.createdAt.toISOString();const next=serializeRecord(record);if(next===content)return{changed:false,file,record:previous};await this.storage.write(file,next);return{changed:true,file,record:parseRecord(next,file)}}
    const next=serializeRecord(record);await this.storage.write(file,next);return{changed:true,file,record:parseRecord(next,file)}
  }
  async listRecords(projectKey){
    const roots=projectKey?["projects/"+projectKey,"global"]:["projects","global"],out=[]
    for(const root of roots)for(const file of await this.storage.list(root)){if(!file.endsWith(".md")||file.endsWith("/INDEX.md"))continue;const r=parseRecord(await this.storage.read(file),file);if(!r||r.visibility!=="shared"||(projectKey&&r.projectKey!=="global"&&r.projectKey!==projectKey)||(r.expiresAt&&r.expiresAt<=new Date()))continue;out.push(r)}
    return out
  }
  async listConflicts(projectKey,{status="open"}={}){
    const roots=projectKey?["projects/"+projectKey,"global"]:["projects","global"],out=[]
    for(const root of roots)for(const file of await this.storage.list(root)){if(!file.endsWith(".json")||!file.includes("/conflicts/"))continue;const c=parseConflict(await this.storage.read(file));if(!c||(projectKey&&c.project_key!=="global"&&c.project_key!==projectKey)||(status&&c.status!==status))continue;out.push(c)}
    return out.sort((a,b)=>a.created_at.localeCompare(b.created_at))
  }
  async detectAndPersistConflicts(projectKey){
    return this.withProjectLock(projectKey,async()=>{
      const records=await this.listRecords(projectKey),accepted=records.filter(r=>r.type==="decision"&&r.status==="accepted"&&r.subjectKey),proposals=records.filter(r=>r.type==="decision"&&r.status==="proposed"&&r.subjectKey),all=await this.listConflicts(projectKey,{status:null}),created=[]
      for(const p of proposals)for(const a of accepted.filter(d=>d.subjectKey===p.subjectKey&&(d.projectKey===p.projectKey||d.projectKey==="global"))){
        const result=classifyDecisionPair(a,p);if(result.kind==="compatible")continue
        const id="conflict-"+createHash("sha256").update(a.id+":"+p.id).digest("hex").slice(0,16),prev=all.find(c=>c.id===id)
        if(prev?.status==="dismissed"||prev?.status==="resolved")continue
        if(prev){created.push(prev);continue}
        const c=createConflict({id,classification:result.kind,acceptedDecisionId:a.id,proposedDecisionId:p.id,projectKey:a.projectKey==="global"?"global":projectKey,scope:a.projectKey==="global"?"global":"project",subjectKey:p.subjectKey,explanation:result.explanation})
        await this.storage.write(conflictPath(c.project_key,id),serializeConflict(c));created.push(c)
      }
      return created
    })
  }
  async read(id,projectKey=null){
    if(!/^[a-z0-9][a-z0-9._-]{1,159}$/i.test(String(id||"")))throw new Error("Invalid memory record ID")
    const roots=projectKey?["projects/"+projectKey,"global"]:["projects","global"]
    for(const root of roots)for(const file of await this.storage.list(root)){if(!file.endsWith("/"+id+".md")&&file!==id+".md")continue;const content=await this.storage.read(file),r=content?parseRecord(content,file):null;if(!r||r.visibility!=="shared"||(projectKey&&r.projectKey!=="global"&&r.projectKey!==projectKey)||(r.expiresAt&&r.expiresAt.getTime()<=Date.now()))continue;return{...r,content}}
    return null
  }
  async readConflict(id,projectKey){const c=(await this.listConflicts(projectKey,{status:null})).find(x=>x.id===id);if(!c)return null;return{...c,accepted:await this.read(c.accepted_decision_id,projectKey),proposed:await this.read(c.proposed_decision_id,projectKey)}}
  async resolveConflict({conflictId,action,expectedVersion,evidence,reason},projectKey){
    if(!["kept_existing","proposal_approved","dismissed_false_positive"].includes(action))throw new Error("Unsupported conflict resolution action")
    if(!evidence||String(evidence).trim().length<8)throw new Error("Explicit user resolution evidence is required")
    return this.withProjectLock(projectKey,async()=>{
      const current=await this.readConflict(conflictId,projectKey);if(!current)throw new Error("Conflict not found")
      if(current.status!=="open"||current.version!==Number(expectedVersion))return{resolved:false,stale:true,conflict:current}
      const old=current.accepted,next=current.proposed;if(!old||!next)throw new Error("Conflict linked records are unavailable")
      const now=new Date().toISOString(),conflict=createConflict({...conflictInput(current),status:action==="dismissed_false_positive"?"dismissed":"resolved",updatedAt:now,resolvedAt:now,version:current.version+1,dismissalReason:reason||null,resolution:{action,timestamp:now,evidence}})
      const operations=[]
      if(action==="kept_existing")operations.push({path:next.path,content:serializeRecord(rawRecord(next,{status:"rejected"}))})
      if(action==="proposal_approved"){
        const peers=(await this.listRecords(projectKey)).filter(r=>r.type==="decision"&&r.status==="accepted"&&r.subjectKey===old.subjectKey&&r.id!==old.id)
        if(peers.length)return{resolved:false,stale:true,conflict:current}
        operations.push({path:old.path,content:serializeRecord(rawRecord(old,{status:"superseded",supersededBy:next.id}))})
        operations.push({path:next.path,content:serializeRecord(rawRecord(next,{status:"accepted",supersedes:old.id,approvalEvidence:{action,targetId:conflictId,timestamp:now,rationale:evidence}}))})
      }
      operations.push({path:conflictPath(current.project_key,conflictId),content:serializeConflict(conflict)})
      await this.applyJournaledOperations(projectKey,conflictId,expectedVersion,operations)
      await this.safeIndex(operations.filter(o=>o.path.endsWith(".md")).map(o=>o.path),{key:projectKey,name:old.project})
      return{resolved:true,conflict}
    })
  }
  async applyJournaledOperations(projectKey,conflictId,expectedVersion,operations){
    const lockPath=".locks/"+projectKey+".lock";await this.storage.ensureDirectory?.(".locks")
    let handle;try{handle=await fs.open(this.storage.resolve(lockPath),"wx",0o600)}catch(e){if(e.code==="EEXIST")throw new Error("Another process is resolving a decision; re-read the conflict");throw e}
    try{
      const latest=parseConflict(await this.storage.read(conflictPath(projectKey,conflictId)))
      if(!latest||latest.status!=="open"||latest.version!==Number(expectedVersion))throw new Error("Conflict changed before commit; re-read required")
      const journalPath=".transactions/"+randomUUID()+".json",journal={schema_version:1,state:"prepared",project_key:projectKey,operations}
      await this.storage.write(journalPath,JSON.stringify(journal))
      for(const op of operations)await this.storage.write(op.path,op.content)
      await this.storage.remove(journalPath)
    }finally{await handle.close();await this.storage.remove(lockPath)}
  }
  async recoverTransactions(){
    for(const file of await this.storage.list(".transactions")){if(!file.endsWith(".json"))continue;try{const j=JSON.parse(await this.storage.read(file));if(j.schema_version!==1||j.state!=="prepared"||!Array.isArray(j.operations))continue;for(const op of j.operations)await this.storage.write(op.path,op.content);await this.storage.remove(file)}catch(e){this.logger("error","Could not recover prepared journal",{file,message:e.message});throw e}}
  }
  async safeIndex(recordsOrPaths,project){
    try{const rows=typeof recordsOrPaths[0]==="string"?await Promise.all(recordsOrPaths.filter(p=>p.endsWith(".md")).map(async p=>parseRecord(await this.storage.read(p),p))):recordsOrPaths;if(rows.length)await this.searchProvider.index?.(rows.filter(Boolean))}catch(e){this.logger("warn","Search index update failed; canonical Markdown committed",{message:e.message})}
    try{await this.rebuildProjectIndex(project.key,project.name)}catch(e){this.logger("warn","Project index projection failed",{message:e.message})}
    try{await this.rebuildGlobalIndex()}catch(e){this.logger("warn","Global index projection failed",{message:e.message})}
  }
  async search({query,projectKey,scope="project",limit}={}){
    await this.detectAndPersistConflicts(projectKey)
    const hits=await this.searchProvider.search({query,projectKey,scope,limit:limit||this.options.search.maxResults}),conflicts=await this.listConflicts(projectKey)
    for(const hit of hits){const linked=conflicts.filter(c=>c.status==="open"&&(c.accepted_decision_id===hit.id||c.proposed_decision_id===hit.id));if(linked.length)hit.conflicts=linked.map(c=>({id:c.id,status:c.status,classification:c.classification,acceptedDecisionId:c.accepted_decision_id,proposedDecisionId:c.proposed_decision_id,explanation:c.explanation,subjectKey:c.subject_key,version:c.version}))}
    return hits
  }
  async readProjectIndex(key){return this.storage.read("projects/"+key+"/INDEX.md")}
  async cleanupExpired(now=new Date()){
    const files=[...await this.storage.list("projects"),...await this.storage.list("global")],removed=[],changed=new Map()
    for(const file of files){if(!file.endsWith(".md")||file.endsWith("/INDEX.md"))continue;const r=parseRecord(await this.storage.read(file),file);if(!r)continue;const expiry=temporaryExpiry(r.type,r.createdAt||now,this.options.retention,r.status);if(expiry&&expiry<=now){await this.storage.remove(file);removed.push(r.id);if(r.projectKey!=="global")changed.set(r.projectKey,r.project)}}
    try{if(removed.length)await this.searchProvider.remove?.(removed)}catch(e){this.logger("warn","Search removal failed",{message:e.message})}
    for(const[k,n]of changed)try{await this.rebuildProjectIndex(k,n)}catch(e){this.logger("warn","Project index rebuild failed",{message:e.message})}
    try{await this.rebuildGlobalIndex()}catch(e){this.logger("warn","Global index rebuild failed",{message:e.message})}
    return{removed}
  }
  async rebuildProjectIndex(key,name=key){const content=await renderProjectIndex(this.storage,key,name,this.options.context.maxIndexChars);await this.storage.write("projects/"+key+"/INDEX.md",content);return content}
  async rebuildAllProjectIndexes(){const projects=new Map();for(const f of await this.storage.list("projects")){if(!f.endsWith(".md")||f.endsWith("/INDEX.md"))continue;const r=parseRecord(await this.storage.read(f),f);if(r&&r.projectKey!=="global")projects.set(r.projectKey,r.project)}for(const[k,n]of projects)await this.rebuildProjectIndex(k,n)}
  async rebuildGlobalIndex(){const content=await renderGlobalIndex(this.storage,3000);await this.storage.write("INDEX.md",content);return content}
  async withProjectLock(key,fn){const previous=this.projectLocks.get(key)||Promise.resolve();let release;const gate=new Promise(resolve=>{release=resolve});const queued=previous.then(()=>gate);this.projectLocks.set(key,queued);await previous;try{return await fn()}finally{release();if(this.projectLocks.get(key)===queued)this.projectLocks.delete(key)}}
}
export function classifyDecisionPair(a,b){
  const first=normalize(a.body),second=normalize(b.body);if(first===second)return{kind:"compatible",explanation:"The normalized claims are identical."}
  if(/\b(?:replace|switch|migrate|instead of|stop using|zamiast|zastąp|przejdź na|wycofaj)\b/i.test(second)||/\b(?:not|never|instead|rather than|stop|do not|don't|no longer|nie|zamiast|nigdy|przestań)\b/i.test(second))return{kind:"conflict",explanation:"Explicit replacement or negation language targets the same decision subject."}
  const x=new Set(first.match(/[\p{L}\p{N}]+/gu)||[]),y=new Set(second.match(/[\p{L}\p{N}]+/gu)||[]),overlap=[...x].filter(w=>y.has(w)&&w.length>3).length/Math.max(1,Math.min(x.size,y.size))
  if(overlap>=.45&&x.size>2&&y.size>2)return{kind:"possible_conflict",explanation:"Same subject and substantial claim overlap; contradiction is uncertain and requires user review."}
  return{kind:"compatible",explanation:"The proposal appears additive or materially distinct."}
}
function normalize(v){return String(v||"").toLowerCase().replace(/^## (decision|rationale)[\s\S]*?\n/gm,"").replace(/[^\p{L}\p{N}]+/gu," ").trim()}
function conflictPath(key,id){return(key==="global"?"global":"projects/"+key)+"/conflicts/"+id+".json"}
function rawRecord(r,c={}){return{schema_version:2,id:r.id,type:r.type,project:r.project,project_key:r.projectKey,title:r.title,status:c.status||r.status,visibility:r.visibility,created_at:r.createdAt?.toISOString()||new Date().toISOString(),expires_at:c.status==="accepted"?null:r.expiresAt?.toISOString()||null,tags:r.tags,subject_key:r.subjectKey,supersedes:c.supersedes||r.supersedes,superseded_by:c.supersededBy||r.supersededBy,approval_evidence:c.approvalEvidence||r.approvalEvidence,body:r.body}}
function conflictInput(c){return{id:c.id,status:c.status,classification:c.classification,acceptedDecisionId:c.accepted_decision_id,proposedDecisionId:c.proposed_decision_id,projectKey:c.project_key,scope:c.scope,subjectKey:c.subject_key,explanation:c.explanation,createdAt:c.created_at,updatedAt:c.updated_at,resolvedAt:c.resolved_at,resolution:c.resolution,version:c.version,dismissalReason:c.dismissal_reason}}

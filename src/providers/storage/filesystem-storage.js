import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { StorageProvider } from "./storage-provider.js"

export class FilesystemStorage extends StorageProvider {
  constructor(root) { super(); this.root=path.resolve(root) }
  resolve(relativePath="") { const resolved=path.resolve(this.root,relativePath); if(resolved!==this.root&&!resolved.startsWith(this.root+path.sep))throw new Error("Memory path escapes storage root: "+relativePath); return resolved }
  async ensure(){await fs.mkdir(this.root,{recursive:true})}
  async ensureDirectory(relative){await fs.mkdir(this.resolve(relative),{recursive:true})}
  async read(relative){try{return await fs.readFile(this.resolve(relative),"utf8")}catch(e){if(e.code==="ENOENT")return null;throw e}}
  async write(relative, content) {
    const target = this.resolve(relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    const temp = target + "." + process.pid + "." + randomUUID() + ".tmp"
    await fs.writeFile(temp, String(content), { encoding: "utf8", mode: 0o600, flag: "wx" })
    try {
      await fs.rename(temp, target)
      return target
    } catch (error) {
      // A failed atomic replace must preserve the previous canonical file and
      // must not accumulate orphaned temp files on subsequent capture retries.
      await fs.unlink(temp).catch(() => {})
      throw error
    }
  }
  async list(relative=""){const dir=this.resolve(relative);let entries;try{entries=await fs.readdir(dir,{withFileTypes:true})}catch(e){if(e.code==="ENOENT")return[];throw e}const out=[];for(const entry of entries){const item=path.posix.join(relative.split(path.sep).join(path.posix.sep),entry.name);if(entry.isDirectory())out.push(...await this.list(item));else if(entry.isFile())out.push(item)}return out}
  async remove(relative){try{await fs.unlink(this.resolve(relative));return true}catch(e){if(e.code==="ENOENT")return false;throw e}}
  async withLock(name,fn,{staleAfterMs=30000,waitMs=5000}={}){
    const safe=String(name).replace(/[^a-zA-Z0-9._-]/g,"_"),lock=".locks/"+safe+".lock";await this.ensureDirectory(".locks")
    const deadline=Date.now()+waitMs;let handle
    while(!handle){
      try{handle=await fs.open(this.resolve(lock),"wx",0o600);await handle.writeFile(JSON.stringify({pid:process.pid,createdAt:Date.now()}))}
      catch(e){
        if(e.code!=="EEXIST")throw e
        try{
          const metadata=JSON.parse(await fs.readFile(this.resolve(lock),"utf8"))
          if(Date.now()-metadata.createdAt>staleAfterMs){
            try{process.kill(Number(metadata.pid),0)}catch(alive){if(alive.code==="ESRCH"){await fs.unlink(this.resolve(lock));continue}}
          }
        }catch(readError){if(readError.code==="ENOENT")continue}
        if(Date.now()>=deadline)throw new Error("Timed out waiting for shared memory lock "+safe)
        await new Promise(resolve=>setTimeout(resolve,25))
      }
    }
    try{return await fn()}finally{await handle.close();await this.remove(lock)}
  }
}

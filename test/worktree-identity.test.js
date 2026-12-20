import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveProject } from "../src/utils/project.js"

async function git(directory,args) {
  const { spawn } = await import("node:child_process")
  await new Promise((resolve,reject)=>{
    const child=spawn("git",args,{cwd:directory,stdio:"ignore"})
    child.on("error",reject)
    child.on("exit",code=>code===0?resolve():reject(new Error("git exited "+code)))
  })
}

test("true Git worktrees with shared origin expose the same memory key",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"shared-memory-worktrees-"))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const bare=path.join(root,"origin.git"),checkout=path.join(root,"checkout"),a=path.join(root,"wt-a"),b=path.join(root,"wt-b")
  await git(root,["init","--bare",bare])
  await git(root,["clone",bare,checkout])
  await git(checkout,["config","user.email","e2e@example.invalid"])
  await git(checkout,["config","user.name","E2E"])
  await fs.writeFile(path.join(checkout,"README.md"),"fixture")
  await git(checkout,["add","README.md"])
  await git(checkout,["commit","-m","fixture"])
  await git(checkout,["push","-u","origin","HEAD"])
  await git(checkout,["branch","a"])
  await git(checkout,["branch","b"])
  await git(checkout,["worktree","add",a,"a"])
  await git(checkout,["worktree","add",b,"b"])
  const [pa,pb]=await Promise.all([resolveProject(a),resolveProject(b)])
  assert.equal(pa.isGit,true)
  assert.equal(pb.isGit,true)
  assert.equal(pa.key,pb.key)
  assert.equal(pa.name,pb.name)
})

test("different origin URLs produce different project keys",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"shared-memory-origin-isolation-"))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const a=path.join(root,"same-name-a"),b=path.join(root,"same-name-b")
  await fs.mkdir(a);await fs.mkdir(b)
  await git(a,["init"]);await git(b,["init"])
  await git(a,["remote","add","origin","https://github.com/acme/project.git"])
  await git(b,["remote","add","origin","https://github.com/elsewhere/project.git"])
  const [pa,pb]=await Promise.all([resolveProject(a),resolveProject(b)])
  assert.notEqual(pa.key,pb.key)
})

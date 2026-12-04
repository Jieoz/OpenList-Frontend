// TEST FIXTURE ONLY: Node controller/adapter <stdio> Gin/fs/op/115 SDK fixture.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { createHash } from "node:crypto"
import vm from "node:vm"
import ts from "typescript"
import { upload115Post } from "./post.ts"
const lines = createInterface({ input: process.stdin })
const input = lines[Symbol.asyncIterator]()
async function rpc(message) {
  process.stdout.write(JSON.stringify(message) + "\n")
  return JSON.parse((await input.next()).value)
}
let stages = [],
  lost = "",
  captured = [],
  sends = 0
const exports = {}
const code = ts.transpileModule(
  readFileSync(new URL("./direct.ts", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  },
).outputText
vm.runInNewContext(code, {
  exports,
  File,
  require: (id) =>
    ({
      "./post": { upload115Post },
      "./util": {
        calculateHash: async (blob, p) => {
          p?.(100)
          return {
            sha1: createHash("sha1")
              .update(Buffer.from(await blob.arrayBuffer()))
              .digest("hex"),
          }
        },
      },
      "~/utils": {
        r: {
          post: async (url, body, options) => {
            assert.equal(url, "/fs/get_direct_upload_info")
            assert.equal(options.headers.Overwrite, false)
            stages.push(body.stage)
            captured.push(body)
            const result = await rpc({ op: "control", body })
            if (lost === body.stage) {
              lost = ""
              throw Error("fixture response lost after processing")
            }
            return result
          },
        },
      },
    })[id] ?? {},
})
globalThis.fetch = async () => {
  sends++
  throw Error("fixture opaque transport uncertainty")
}
async function reset(mode = "") {
  await rpc({ op: "reset", mode })
  stages = []
  captured = []
  sends = 0
  lost = ""
}
async function upload(file, path = "/folder/file.bin") {
  return exports.Post115Upload(path, file, () => {}, false, false, false)
}
// Pure handshake response loss is recoverable without starting an upload.
await reset()
lost = "prepare"
let f = new File(["abc"], "file.bin")
await assert.rejects(upload(f))
assert.equal((await rpc({ op: "metrics" })).inits, 0)
await upload(f)
assert.deepEqual(stages, ["prepare", "prepare", "init"])
assert.equal((await rpc({ op: "metrics" })).sessions, 1)
assert.equal((await rpc({ op: "metrics" })).tokens, 0)
assert.equal(captured.at(-1).session.length, 48)
// Lost init response: caller already holds session; Retry is only status.
await reset()
lost = "init"
f = new File(["abc"], "file.bin")
await assert.rejects(upload(f))
await upload(f)
assert.deepEqual(stages, ["prepare", "init", "status"])
assert.equal((await rpc({ op: "metrics" })).inits, 1)
// SDK mutation happened, but both init response and immediate readback fail.
await reset("server-error")
f = new File(["abc"], "file.bin")
await assert.rejects(upload(f))
const duplicated = await rpc({ op: "control", body: captured.at(-1) })
assert.notEqual(duplicated.code, 200)
assert.equal((await rpc({ op: "metrics" })).inits, 1)
await rpc({ op: "recover" })
await upload(f)
assert.deepEqual(stages, ["prepare", "init", "status"])
assert.equal((await rpc({ op: "metrics" })).inits, 1)
// Deterministic permission refusal before prepare: safe retry when restored.
await reset()
await rpc({ op: "permission", permission: 0 })
f = new File(["abc"], "file.bin")
await assert.rejects(upload(f))
await rpc({ op: "permission", permission: 8 })
await upload(f)
assert.deepEqual(stages, ["prepare", "prepare", "init"])
assert.equal((await rpc({ op: "metrics" })).inits, 1)
// Full quota is a deterministic pure-prepare refusal, not a poisoned attempt.
await reset()
f = new File(["abc"], "file.bin")
const base = {
  tool: "115Post",
  path: encodeURIComponent("/folder"),
  file_size: 3,
  sha1: createHash("sha1").update("abc").digest("hex"),
  pre_sha1: createHash("sha1").update("abc").digest("hex"),
  stage: "prepare",
}
for (let i = 0; i < 8; i++) {
  const r = await rpc({
    op: "control",
    body: { ...base, file_name: "reserved-" + i },
  })
  assert.equal(r.code, 200)
}
await assert.rejects(upload(f))
assert.equal((await rpc({ op: "metrics" })).inits, 0)
await rpc({ op: "expire" })
await upload(f)
assert.deepEqual(stages, ["prepare", "prepare", "init"])
// Body attempted at most once; retry cannot obtain a second capability.
await reset("body")
f = new File(["abc"], "file.bin")
// Return unconfirmed immediately in the test to avoid production polling delays.
let cancelAfterSend = false
const beforeFetch = globalThis.fetch
globalThis.fetch = async (...args) => {
  cancelAfterSend = true
  return beforeFetch(...args)
}
let stop
await assert.rejects(
  exports.Post115Upload(
    "/folder/file.bin",
    f,
    (k, v) => {
      if (k === "cancel") stop = v
      if (k === "status" && v === "backending" && cancelAfterSend) stop?.()
    },
    false,
    false,
    false,
  ),
)
await assert.rejects(upload(f))
assert.equal(sends, 1)
assert.equal(stages.filter((x) => x === "init").length, 1)
console.error(
  "F1 real controller/adapter + Gin/fs/op/115 SDK fixture: 6 cases passed (not live)",
)
// F2: decoded logical paths cross the real adapter and Gin/fs/op unchanged.
for (const [path, dir] of [
  ["/literal%41", "encoded-id"],
  ["/100%", "percent-id"],
  ["/literalA", "adjacent-id"],
  ["/literal%2F", "slash-id"],
  ["/literal", "literal-id"],
  ["/中文+目录", "unicode-id"],
]) {
  await reset()
  await upload(new File(["abc"], "file.bin"), path + "/file.bin")
  const m = await rpc({ op: "metrics" })
  assert.equal(
    m.path,
    "/bridge" + path,
    "resolved path must equal selected directory",
  )
  assert.equal(
    m.dir,
    dir,
    "actual driver target ID must not be adjacent decoded directory",
  )
  assert.equal(m.inits, 1)
  assert.ok(captured.every((r) => r.path === encodeURIComponent(path)))
}
console.error(
  "F2 adapter→Gin/fs/op→115 driver exact directory: 6 cases passed (not live)",
)
lines.close()

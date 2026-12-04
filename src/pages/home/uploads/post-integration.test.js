import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import ts from "typescript"
import { upload115Post } from "./post.ts"
import { createHash } from "node:crypto"
import { createStore } from "solid-js/store"
const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8")
function compile(name, mocks = {}, globals = {}) {
  const exports = {}
  const code = ts.transpileModule(source(name), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  vm.runInNewContext(code, {
    exports,
    require: (id) => mocks[id] ?? {},
    ...globals,
  })
  return exports
}
test("cancel handler survives real Solid store without being called as updater", async () => {
  const { setUploadValue } = compile("./types.ts")
  assert.equal(
    typeof setUploadValue,
    "function",
    "safe UI store setter missing",
  )
  const [state, setState] = createStore({
    uploads: [{ path: "file.bin", status: "pending" }],
  })
  let calls = 0
  setUploadValue(setState, "file.bin", "cancel", () => calls++)
  assert.equal(calls, 0)
  assert.equal(typeof state.uploads[0].cancel, "function")
  state.uploads[0].cancel()
  assert.equal(calls, 1)
})

test("115 tool is advertised only by 115 and sidecars cannot silently switch to VPS", () => {
  const store = { direct_upload_tools: [] }
  const m = compile("./uploads.ts", {
    "~/store": { objStore: store, getSettingBool: () => false },
    "./direct": { HttpDirectUpload() {}, Post115Upload() {} },
  })
  assert.equal(
    m.getUploads().some((x) => x.name === "115 POST (64 MiB)"),
    false,
  )
  store.direct_upload_tools = ["115Post"]
  const available = m.getUploads()
  const current = available.find((x) => x.name === "115 POST (64 MiB)")
  assert.ok(current, "115 tool missing from existing uploader list")
  assert.equal(
    m.getEffectiveUploader(available, current, true),
    current,
    "must not use Stream when 115 selected",
  )
  store.direct_upload_tools = ["HttpDirect"]
  assert.equal(
    m.getUploads().some((x) => x.name === "115 POST (64 MiB)"),
    false,
  )
  assert.equal(
    m.getUploads().some((x) => x.name === "HTTP Direct"),
    true,
  )
})
test("real upload adapter uses existing same-origin control and hash worker", async () => {
  const calls = []
  let hashes = 0
  const m = compile(
    "./direct.ts",
    {
      "./post": { upload115Post },
      "./util": {
        calculateHash: async (blob, p) => {
          hashes++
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
            calls.push({ url, body, options })
            return {
              code: 200,
              data: {
                stage: body.stage === "prepare" ? "prepared" : "confirmed",
                session: "fixture",
                expires: Date.now() / 1000 + 900,
                file_id: "fixture",
              },
            }
          },
        },
      },
    },
    { File },
  )
  assert.equal(typeof m.Post115Upload, "function", "adapter missing")
  await m.Post115Upload(
    "/folder/file.bin",
    new File(["abc"], "file.bin"),
    () => {},
    false,
    true,
    false,
  )
  assert.equal(hashes, 2)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, "/fs/get_direct_upload_info")
  assert.equal(calls[0].body.tool, "115Post")
  assert.equal(calls[0].options.headers.Overwrite, false)
  await assert.rejects(
    m.Post115Upload(
      "/folder/x",
      new File(["abc"], "x"),
      () => {},
      false,
      false,
      false,
      { formats: ["torrent"] },
    ),
    /sidecar/,
  )
  assert.equal(calls.length, 2)
})
test("existing hash-worker streams exact full/prefix/inclusive challenge SHA1", async () => {
  const messages = []
  const scope = { postMessage: (m) => messages.push(m) }
  const wasm = await import("hash-wasm")
  compile("./hash-worker.ts", { "hash-wasm": wasm }, { self: scope })
  const data = Buffer.alloc(200003)
  for (let i = 0; i < data.length; i++) data[i] = i % 251
  const file = new File([data], "hash.bin")
  for (const [start, end] of [
    [0, data.length],
    [0, 131072],
    [129999, 130153],
  ]) {
    messages.length = 0
    await scope.onmessage({ data: { file: file.slice(start, end) } })
    assert.equal(messages.at(-1).type, "result")
    assert.equal(
      messages.at(-1).hash.sha1,
      createHash("sha1").update(data.subarray(start, end)).digest("hex"),
    )
    const progress = messages
      .filter((x) => x.type === "progress")
      .map((x) => x.progress)
    assert.equal(progress.at(-1), 100)
    assert.ok(progress.every((x) => x > 0 && x <= 100))
  }
})

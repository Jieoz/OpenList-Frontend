import test from "node:test"
import assert from "node:assert/strict"
import { upload115Post } from "./post.ts"
const hash = async () => ({ sha1: "A".repeat(40) })
const prepared = {
  stage: "prepared",
  session: "fixture",
  expires: Date.now() / 1000 + 900,
}
for (const failure of [
  "lost prepare response",
  "permission refused",
  "quota refused",
]) {
  test("pure prepare recovers after " + failure, async () => {
    const file = new File(["abc"], "file.bin"),
      stages = []
    let first = true
    const deps = {
      hash,
      control: async (r) => {
        stages.push(r.stage)
        if (first) {
          first = false
          throw Error(failure)
        }
        return r.stage === "prepare"
          ? prepared
          : { ...prepared, stage: "confirmed", file_id: "id" }
      },
    }
    await assert.rejects(upload115Post("/f/file.bin", file, () => {}, deps))
    await upload115Post("/f/file.bin", file, () => {}, deps)
    assert.deepEqual(stages, ["prepare", "prepare", "init"])
  })
}
test("recovered consumed prepare never replays init or body", async () => {
  const file = new File(["abc"], "file.bin"),
    stages = []
  let first = true,
    sends = 0
  const deps = {
    hash,
    control: async (r) => {
      stages.push(r.stage)
      if (first) {
        first = false
        throw Error("lost handshake")
      }
      return { ...prepared, stage: "confirmed", file_id: "id" }
    },
    send: async () => {
      sends++
    },
  }
  await assert.rejects(upload115Post("/f/file.bin", file, () => {}, deps))
  await upload115Post("/f/file.bin", file, () => {}, deps)
  assert.deepEqual(stages, ["prepare", "prepare"])
  assert.equal(sends, 0)
})

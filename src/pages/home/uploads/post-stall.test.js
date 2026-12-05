import test from "node:test"
import assert from "node:assert/strict"
import { upload115Post } from "./post.ts"

const hash = async () => ({ sha1: "A".repeat(40) })
const baseState = {
  stage: "prepared",
  session: "fixture",
  expires: Math.floor(Date.now() / 1000) + 900,
}

// A send() that hangs until aborted, simulating an OSS write leg stalled past
// the signed policy deadline.
const stalledSend = () => (url, init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () =>
      reject(new Error("stalled past deadline")),
    )
  })

test("stalled OSS POST aborts at the deadline, re-signs via resume and completes", async () => {
  const file = new File(["abc"], "file.bin")
  const stages = []
  const msgs = []
  const bodies = []
  let post = 0
  const deps = {
    hash,
    control: async (r) => {
      stages.push(r.stage)
      if (r.stage === "prepare") return baseState
      if (r.stage === "init")
        return {
          ...baseState,
          stage: "upload",
          deadline: Math.floor(Date.now() / 1000) + 1,
          upload_url: "https://bucket.oss-cn-shenzhen.aliyuncs.com/",
          fields: { key: "object-first", policy: "p1", Signature: "s1" },
        }
      if (r.stage === "resume") {
        bodies.push("resume")
        return {
          ...baseState,
          stage: "upload",
          deadline: Math.floor(Date.now() / 1000) + 600,
          upload_url: "https://bucket.oss-cn-shenzhen.aliyuncs.com/",
          fields: { key: "object-resumed", policy: "p2", Signature: "s2" },
        }
      }
      // status
      return post >= 2
        ? { ...baseState, stage: "confirmed", file_id: "id1" }
        : { ...baseState, stage: "confirming" }
    },
    send: async (url, init) => {
      post++
      bodies.push(init.body.get("key"))
      if (post === 1) {
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(new Error("stalled")),
          )
        })
      }
      return "opaque"
    },
  }
  await upload115Post("/f/file.bin", file, (k, v) => {
    if (k === "msg") msgs.push(v)
  }, deps)
  assert.equal(post, 2)
  assert.deepEqual(stages, ["prepare", "init", "status", "resume", "status"])
  assert.deepEqual(bodies, ["object-first", "resume", "object-resumed"])
  assert.ok(
    msgs.some((m) => m.includes("retrying with fresh credentials (1/2)")),
    "the retry must be announced to the user",
  )
})

test("refused resume surfaces the backend's real reason", async () => {
  const file = new File(["abc"], "file.bin")
  const stages = []
  const deps = {
    hash,
    control: async (r) => {
      stages.push(r.stage)
      if (r.stage === "prepare") return baseState
      if (r.stage === "init")
        return {
          ...baseState,
          stage: "upload",
          deadline: Math.floor(Date.now() / 1000) + 1,
          upload_url: "https://bucket.oss-cn-shenzhen.aliyuncs.com/",
          fields: { key: "object-first" },
        }
      if (r.stage === "resume")
        throw new Error("115 upload resume: signature rejected (code 990001)")
      return { ...baseState, stage: "confirming" }
    },
    send: stalledSend(),
  }
  await assert.rejects(
    upload115Post("/f/file.bin", file, () => {}, deps),
    /115 upload resume: signature rejected \(code 990001\)/,
  )
  assert.deepEqual(stages, ["prepare", "init", "status", "resume"])
})

test("three stalled POSTs exhaust the resume budget and name the host", async () => {
  const file = new File(["abc"], "file.bin")
  let post = 0
  const keys = []
  const deps = {
    hash,
    control: async (r) => {
      if (r.stage === "prepare") return baseState
      if (r.stage === "init" || r.stage === "resume")
        return {
          ...baseState,
          stage: "upload",
          deadline: Math.floor(Date.now() / 1000) + 1,
          upload_url: "https://bucket.oss-cn-shenzhen.aliyuncs.com/",
          fields: { key: `object-${r.stage}-${post}` },
        }
      if (r.stage === "cancel") return { ...baseState, stage: "unconfirmed" }
      return { ...baseState, stage: "confirming" }
    },
    send: async (url, init) => {
      post++
      keys.push(init.body.get("key"))
      await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new Error("stalled")),
        )
      })
    },
    delay: async () => {},
  }
  await assert.rejects(
    upload115Post("/f/file.bin", file, () => {}, deps),
    (err) =>
      /kept stalling \(3 attempts\)/.test(err.message) &&
      err.message.includes("oss-cn-shenzhen.aliyuncs.com"),
  )
  assert.equal(post, 3)
  assert.equal(new Set(keys).size, 3, "each attempt used a fresh policy")
})

test("definite init rejection surfaces the upstream stage, code and message", async () => {
  const file = new File(["abc"], "file.bin")
  const deps = {
    hash,
    control: async (r) => {
      if (r.stage === "prepare") return baseState
      throw new Error("115 upload init: system busy (code 998)")
    },
    send: async () => {
      throw new Error("body must never be sent")
    },
  }
  await assert.rejects(
    upload115Post("/f/file.bin", file, () => {}, deps),
    /115 upload init: system busy \(code 998\)/,
  )
})

test("prepare rejection surfaces the backend reason, not a generic refusal", async () => {
  const file = new File(["abc"], "file.bin")
  const deps = {
    hash,
    control: async () => {
      throw new Error("115 list: no permission (code 701003)")
    },
  }
  await assert.rejects(
    upload115Post("/f/file.bin", file, () => {}, deps),
    /115 list: no permission \(code 701003\)/,
  )
})

test("i18n resolver translates the stall retry message with its parameter", async () => {
  const file = new File(["abc"], "file.bin")
  const msgs = []
  let post = 0
  const deps = {
    hash,
    tr: (key) =>
      key === "home.upload.post_stall_retry"
        ? "115 直传停滞，正在用新凭证重试（{n}/2）……"
        : key === "home.upload.post_uploading"
          ? "上传中"
          : undefined,
    control: async (r) => {
      if (r.stage === "prepare") return baseState
      if (r.stage === "init")
        return {
          ...baseState,
          stage: "upload",
          deadline: Math.floor(Date.now() / 1000) + 1,
          upload_url: "https://bucket.oss-cn-shenzhen.aliyuncs.com/",
          fields: { key: "o1" },
        }
      if (r.stage === "resume")
        return {
          ...baseState,
          stage: "upload",
          deadline: Math.floor(Date.now() / 1000) + 600,
          upload_url: "https://bucket.oss-cn-shenzhen.aliyuncs.com/",
          fields: { key: "o2" },
        }
      return post >= 2
        ? { ...baseState, stage: "confirmed", file_id: "id1" }
        : { ...baseState, stage: "confirming" }
    },
    send: async (_url, init) => {
      post++
      if (post === 1) {
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(new Error("stalled")),
          )
        })
      }
      return "opaque"
    },
  }
  await upload115Post("/f/file.bin", file, (k, v) => {
    if (k === "msg") msgs.push(v)
  }, deps)
  assert.ok(
    msgs.includes("115 直传停滞，正在用新凭证重试（1/2）……"),
    "translated stall message with {n} substituted",
  )
})

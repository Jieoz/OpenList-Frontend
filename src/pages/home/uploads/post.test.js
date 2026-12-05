import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
const mod = await import("./post.ts").catch(() => ({}))
const hash = async (blob, progress) => {
  progress?.(100)
  return {
    sha1: createHash("sha1")
      .update(Buffer.from(await blob.arrayBuffer()))
      .digest("hex"),
  }
}
const info = {
  stage: "upload",
  session: "fixture-session",
  expires: Math.floor(Date.now() / 1000) + 900,
  upload_url: "https://fixture.oss-cn-shenzhen.aliyuncs.com/",
  fields: {
    key: "fixture/object",
    policy: "fixture-policy",
    callback: "fixture-callback",
    "x:cid": "0",
  },
}
test("whole-file opaque POST requires backend confirmation and file is last", async () => {
  assert.equal(
    typeof mod.upload115Post,
    "function",
    "whole-file POST uploader missing",
  )
  const events = []
  const stages = []
  let sends = 0
  let sent
  const file = new File(["abc"], "sample.bin")
  await mod.upload115Post(
    "/fixture/sample.bin",
    file,
    (k, v) => events.push([k, v]),
    {
      hash,
      control: async (req) => {
        stages.push(req)
        if (req.stage === "prepare") return { ...info, stage: "prepared" }
        return req.stage === "init"
          ? info
          : { ...info, stage: "confirmed", file_id: "fixture-id" }
      },
      send: async (url, options) => {
        sends++
        sent = { url, options }
        return { type: "opaque", status: 0 }
      },
      delay: async () => {},
    },
  )
  assert.equal(sends, 1)
  assert.deepEqual(
    stages.map((s) => s.stage),
    ["prepare", "init", "status"],
  )
  // Assert outside send: production deliberately catches transport failures.
  // Assertions inside this fixture would otherwise be swallowed by that path.
  assert.equal(sent.url, info.upload_url)
  assert.equal(sent.options.method, "POST")
  assert.equal(sent.options.mode, "no-cors")
  assert.equal(sent.options.headers, undefined)
  assert.equal(sent.options.credentials, "omit")
  assert.equal([...sent.options.body.keys()].at(-1), "file")
  assert.equal(await sent.options.body.get("file").text(), "abc")
  assert.equal(
    stages[0].sha1,
    createHash("sha1").update("abc").digest("hex").toUpperCase(),
  )
  assert.equal(stages[0].pre_sha1, stages[0].sha1)
  assert.ok(events.some(([k, v]) => k === "status" && v === "backending"))
  assert.equal(events.filter(([k]) => k === "msg").at(-1)[1], "")
  const uploading = events.findIndex(
    ([k, v]) => k === "status" && v === "uploading",
  )
  assert.ok(
    !events.slice(uploading).some(([k, v]) => k === "progress" && v > 0),
    "no fabricated transport progress",
  )
})

test("challenge uses inclusive validated worker slice and never exposes sign key", async () => {
  const slices = []
  const stages = []
  await mod.upload115Post(
    "/f/challenge.bin",
    new File(["abcd"], "challenge.bin"),
    () => {},
    {
      hash: async (blob, p) => {
        slices.push(await blob.text())
        return hash(blob, p)
      },
      control: async (req) => {
        stages.push(req)
        if (req.stage === "prepare") return { ...info, stage: "prepared" }
        if (req.stage === "init")
          return { ...info, stage: "challenge", range: [1, 2] }
        if (req.stage === "challenge") {
          assert.equal(
            req.range_sha1,
            createHash("sha1").update("bc").digest("hex").toUpperCase(),
          )
          return { ...info, stage: "confirming" }
        }
        return { ...info, stage: "confirmed", file_id: "id" }
      },
      send: async () => {
        assert.fail("dedup must not send body")
      },
      delay: async () => {},
    },
  )
  assert.deepEqual(slices, ["abcd", "abcd", "bc"])
  assert.deepEqual(
    stages.map((s) => s.stage),
    ["prepare", "init", "challenge", "status"],
  )
})
test("transport failure is reconciled before success; no automatic resend", async () => {
  let sends = 0
  let controls = 0
  await mod.upload115Post(
    "/f/timeout.bin",
    new File(["abc"], "timeout.bin"),
    () => {},
    {
      hash,
      control: async (req) => {
        controls++
        if (req.stage === "prepare") return { ...info, stage: "prepared" }
        return req.stage === "init"
          ? info
          : { ...info, stage: "confirmed", file_id: "id" }
      },
      send: async () => {
        sends++
        throw new Error("fixture network failure")
      },
      delay: async () => {},
    },
  )
  assert.equal(sends, 1)
  assert.equal(controls, 3)
})
test("unconfirmed retry is status only and cancellation reads registration", async () => {
  const file = new File(["abc"], "uncertain.bin")
  let sends = 0
  let init = 0
  let status = 0
  let cancel = 0
  let found = false
  const deps = {
    hash,
    control: async (req) => {
      if (req.stage === "prepare") return { ...info, stage: "prepared" }
      if (req.stage === "init") {
        init++
        return info
      }
      if (req.stage === "cancel") cancel++
      else status++
      return {
        ...info,
        stage: found ? "confirmed" : "unconfirmed",
        file_id: found ? "id" : undefined,
      }
    },
    send: async () => {
      sends++
      return { type: "opaque" }
    },
    delay: async () => {},
  }
  await assert.rejects(
    mod.upload115Post("/f/uncertain.bin", file, () => {}, deps),
    /not confirmed/,
  )
  assert.equal(cancel, 1)
  assert.ok(status <= 20)
  found = true
  await mod.upload115Post("/f/uncertain.bin", file, () => {}, deps)
  assert.equal(init, 1)
  assert.equal(sends, 1)
})
test("cancel during POST aborts body and confirms without cleanup promise", async () => {
  let stop
  const stages = []
  await assert.rejects(
    mod.upload115Post(
      "/f/cancel.bin",
      new File(["abc"], "cancel.bin"),
      (k, v) => {
        if (k === "cancel") stop = v
      },
      {
        hash,
        control: async (req) => {
          stages.push(req.stage)
          if (req.stage === "prepare") return { ...info, stage: "prepared" }
          return req.stage === "init" ? info : { ...info, stage: "unconfirmed" }
        },
        send: async (_url, options) => {
          assert.equal(typeof stop, "function")
          stop()
          assert.equal(options.signal.aborted, true)
          throw new Error("aborted")
        },
        delay: async () => {},
      },
    ),
    /not confirmed/,
  )
  assert.deepEqual(stages, ["prepare", "init", "cancel"])
})
test("oversize and malicious ranges never upload or proxy", async () => {
  let calls = 0
  const deps = {
    hash,
    control: async (req) => {
      calls++
      if (req.stage === "prepare") return { ...info, stage: "prepared" }
      return { ...info, stage: "challenge", range: [0, 999] }
    },
    send: async () => assert.fail("must not send"),
  }
  await assert.rejects(
    mod.upload115Post("/f/big", { size: 4294967297 }, () => {}, deps),
    /4 GiB/,
  )
  assert.equal(calls, 0)
  await assert.rejects(
    mod.upload115Post("/f/range", new File(["abc"], "range"), () => {}, deps),
    /range/,
  )
})
test("ambiguous init is not repeated on manual retry", async () => {
  const stages = []
  const file = new File(["abc"], "init-timeout")
  const deps = {
    hash,
    control: async (req) => {
      stages.push(req.stage)
      if (req.stage === "prepare") return { ...info, stage: "prepared" }
      if (req.stage === "init") throw new Error("fixture init timeout")
      return { ...info, stage: "confirmed", file_id: "fixture-id" }
    },
  }
  await assert.rejects(
    mod.upload115Post("/f/init-timeout", file, () => {}, deps),
  )
  await mod.upload115Post("/f/init-timeout", file, () => {}, deps)
  assert.deepEqual(stages, ["prepare", "init", "status"])
})

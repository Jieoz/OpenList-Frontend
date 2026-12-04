import type { SetUpload } from "./types"

export interface PostState {
  stage:
    | "prepared"
    | "challenge"
    | "upload"
    | "confirming"
    | "confirmed"
    | "unconfirmed"
  session: string
  expires: number
  upload_url?: string
  fields?: Record<string, string>
  range?: number[]
  file_id?: string
}
export interface PostRequest {
  path: string
  file_name: string
  file_size: number
  tool: "115Post"
  stage: "prepare" | "init" | "challenge" | "status" | "cancel"
  session?: string
  sha1: string
  pre_sha1: string
  range_sha1?: string
}
export interface PostDependencies {
  hash: (
    blob: Blob,
    progress?: (value: number) => void,
  ) => Promise<{ sha1: string }>
  control: (request: PostRequest) => Promise<PostState>
  send?: typeof fetch
  delay?: () => Promise<void>
}

// Weak references retain metadata, never policies or file bytes, for status-only retries.
const attempts = new WeakMap<File, Map<string, PostRequest>>()
const unconfirmed =
  "115 registration not confirmed. Retry checks status only; unregistered OSS data cannot be cleaned up here."

export async function upload115Post(
  uploadPath: string,
  file: File,
  setUpload: SetUpload,
  deps: PostDependencies,
): Promise<undefined> {
  if (file.size < 1 || file.size > 67108864)
    throw new Error("115 POST supports 1 byte to 64 MiB; no proxy fallback")
  const controller = new AbortController()
  setUpload("cancel", () => controller.abort())
  setUpload("speed", 0)
  const delay =
    deps.delay ??
    (() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))
  let request = attempts.get(file)?.get(uploadPath)
  let state: PostState | undefined
  const check = async (stage: "status" | "cancel") => {
    setUpload("status", "backending")
    setUpload("indeterminate", true)
    setUpload(
      "msg",
      "Confirming registration in 115 (no transfer percentage available)",
    )
    return deps.control({ ...request!, stage })
  }
  try {
    if (request?.session) {
      // Never replay init, challenge or the body on a UI retry.
      state = await check("status")
    } else {
      if (!request) {
        setUpload("status", "hashing")
        setUpload("indeterminate", false)
        const full = await deps.hash(file, (p) => setUpload("progress", p))
        const prefix = await deps.hash(file.slice(0, 131072))
        if (controller.signal.aborted)
          throw new Error("Cancelled before upload initialization")
        const cut = uploadPath.lastIndexOf("/")
        request = {
          path: uploadPath.slice(0, cut) || "/",
          file_name: uploadPath.slice(cut + 1),
          file_size: file.size,
          tool: "115Post",
          stage: "prepare",
          sha1: full.sha1.toUpperCase(),
          pre_sha1: prefix.sha1.toUpperCase(),
        }
        const paths = attempts.get(file) ?? new Map<string, PostRequest>()
        paths.set(uploadPath, request)
        attempts.set(file, paths)
      }
      // prepare is read-only upstream; lost/refused responses can be retried.
      state = await deps.control({ ...request, stage: "prepare" })
      if (!state.session)
        throw new Error(
          "115 preparation failed; no upload started, preparation may be retried",
        )
      request.session = state.session
      // Persist recovery handle before the first possible external mutation.
      // A recovered consumed prepare must never replay init/challenge/body.
      if (state.stage === "prepared" && !controller.signal.aborted) {
        request.stage = "init"
        state = await deps.control({ ...request })
      }
      if (state.stage === "challenge" && !controller.signal.aborted) {
        const range = state.range
        if (
          !range ||
          range.length !== 2 ||
          !range.every(Number.isSafeInteger) ||
          range[0] < 0 ||
          range[1] < range[0] ||
          range[1] >= file.size
        )
          throw new Error("Invalid 115 hash challenge range")
        const digest = await deps.hash(
          file.slice(range[0], range[1] + 1),
          (p) => setUpload("progress", p),
        )
        if (!controller.signal.aborted) {
          // Like init, a failed challenge control request must only be reconciled.
          try {
            state = await deps.control({
              ...request,
              stage: "challenge",
              range_sha1: digest.sha1.toUpperCase(),
            })
          } catch {
            state = await check("status")
          }
        }
      }
      if (state.stage === "upload" && !controller.signal.aborted) {
        const endpoint = new URL(state.upload_url!)
        if (
          endpoint.protocol !== "https:" ||
          !/^[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(
            endpoint.hostname,
          ) ||
          endpoint.port ||
          endpoint.username ||
          endpoint.password ||
          endpoint.search ||
          endpoint.hash ||
          !state.fields ||
          "file" in state.fields
        )
          throw new Error("Invalid 115 POST capability")
        const form = new FormData()
        for (const [key, value] of Object.entries(state.fields))
          form.append(key, value)
        form.append("file", file)
        setUpload("status", "uploading")
        setUpload("indeterminate", true)
        setUpload("progress", 0)
        setUpload(
          "msg",
          "Uploading directly to 115; transport progress is unavailable",
        )
        const timer = setTimeout(() => controller.abort(), 300000)
        try {
          // redirect must stay "follow" (the default): Chrome rejects a no-cors
          // fetch that sets redirect:"error" synchronously, so the OSS POST would
          // never leave the browser. The validated https aliyuncs endpoint plus
          // the opaque response keep the transport contained.
          await (deps.send ?? fetch)(endpoint.href, {
            method: "POST",
            mode: "no-cors",
            credentials: "omit",
            body: form,
            signal: controller.signal,
          })
        } catch {
          // Opaque, rejected and timed-out requests are all unconfirmed.
        } finally {
          clearTimeout(timer)
        }
      }
    }
    if (controller.signal.aborted) {
      state = await check("cancel")
    } else {
      for (let i = 0; i < 20; i++) {
        // Even init status=2 must already have been listed by the backend.
        if (state?.stage === "confirmed" && state.file_id) return undefined
        state = await check("status")
        if (state.stage === "confirmed" && state.file_id) return undefined
        if (controller.signal.aborted || state.stage === "unconfirmed") break
        await delay()
      }
      state = await check("cancel")
    }
    if (state.stage !== "confirmed" || !state.file_id)
      throw new Error(unconfirmed)
    return undefined
  } finally {
    setUpload("cancel", undefined)
    if (state?.stage === "confirmed" && state.file_id) setUpload("msg", "")
    setUpload("indeterminate", false)
  }
}

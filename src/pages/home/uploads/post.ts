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
  deadline?: number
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
  stage:
    | "prepare"
    | "init"
    | "challenge"
    | "status"
    | "resume"
    | "cancel"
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
  /**
   * Safety margin in milliseconds subtracted from the server-signed policy
   * deadline before a stalled POST is aborted and retried via resume.
   */
  stallMarginMs?: number
  /**
   * Optional i18n resolver for home.upload.* message keys. Absent in tests
   * and non-app contexts; the English fallback keeps every message usable.
   */
  tr?: (key: string) => string | undefined
}

// Weak references retain metadata, never policies or file bytes, for status-only retries.
const attempts = new WeakMap<File, Map<string, PostRequest>>()

// Messages resolve through the injected i18n translator when present, so the
// UI language applies; the English fallback keeps tests and tooling working.
const msg = (
  tr: PostDependencies["tr"],
  key: string,
  en: string,
): string => {
  const v = tr?.(key)
  return typeof v === "string" && v.length > 0 ? v : en
}

export async function upload115Post(
  uploadPath: string,
  file: File,
  setUpload: SetUpload,
  deps: PostDependencies,
): Promise<undefined> {
  if (file.size < 1 || file.size > 4294967296)
    throw new Error(
      msg(
        deps.tr,
        "home.upload.post_limit",
        "115 direct upload supports 1 byte to 4 GiB per file; a stalled transfer is retried up to twice with fresh credentials. Larger files need the 115 official client; this site will not relay them through its server.",
      ),
    )
  const controller = new AbortController()
  setUpload("cancel", () => controller.abort())
  setUpload("speed", 0)
  const delay =
    deps.delay ??
    (() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))
  // Across all POST attempts: how many left and which OSS host they targeted.
  let postTries = 0
  let lastHost = ""
  let request = attempts.get(file)?.get(uploadPath)
  let state: PostState | undefined
  const check = async (stage: "status" | "cancel") => {
    setUpload("status", "backending")
    setUpload("indeterminate", true)
    setUpload(
      "msg",
      msg(
        deps.tr,
        "home.upload.post_confirming",
        "Verifying the upload result with 115 (no transfer percentage available)...",
      ),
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
          throw new Error(
          msg(deps.tr, "home.upload.post_cancelled", "Cancelled before upload initialization"),
        )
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
          msg(
            deps.tr,
            "home.upload.post_prepare_failed",
            "115 preparation failed; no upload started, preparation may be retried",
          ),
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
          throw new Error(
            msg(
              deps.tr,
              "home.upload.post_invalid_challenge",
              "Invalid 115 hash challenge range",
            ),
          )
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
        const margin = deps.stallMarginMs ?? 5000
        // The server clamps the signing window to 5 minutes; a POST still
        // running at the deadline cannot succeed, so abort and re-sign via
        // resume instead of hanging on an opaque request for an hour.
        while (!controller.signal.aborted) {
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
            throw new Error(
              msg(deps.tr, "home.upload.post_invalid_capability", "Invalid 115 POST capability"),
            )
          lastHost = endpoint.hostname
          const form = new FormData()
          for (const [key, value] of Object.entries(state.fields))
            form.append(key, value)
          form.append("file", file)
          setUpload("status", "uploading")
          setUpload("indeterminate", true)
          setUpload("progress", 0)
          setUpload(
            "msg",
            msg(
              deps.tr,
              "home.upload.post_uploading",
              "Uploading directly to 115 storage: your browser sends the file to 115, not through this server. Browser security hides the transfer percentage, so keep this page open; the result is verified with 115 afterwards.",
            ),
          )
          postTries++
          const postAbort = new AbortController()
          const onUserCancel = () => postAbort.abort()
          controller.signal.addEventListener("abort", onUserCancel)
          const deadlineMs =
            (state.deadline && state.deadline > 0
              ? state.deadline * 1000
              : Date.now() + 290000) - margin
          let stalled = false
          const timer = setTimeout(
            () => {
              stalled = true
              postAbort.abort()
            },
            Math.max(deadlineMs - Date.now(), 1000),
          )
          let sendFailed = false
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
              signal: postAbort.signal,
            })
          } catch {
            sendFailed = true
          } finally {
            clearTimeout(timer)
            controller.signal.removeEventListener("abort", onUserCancel)
          }
          if (controller.signal.aborted) break
          // Reconcile once before deciding: the opaque POST may have landed.
          state = await check("status")
          if (state.stage === "confirmed" && state.file_id) return undefined
          if (!(stalled || sendFailed)) break
          if (postTries > 2) break // resume budget (two re-signs) exhausted
          setUpload(
            "msg",
            msg(
              deps.tr,
              "home.upload.post_stall_retry",
              "115 direct transfer stalled; retrying with fresh credentials ({n}/2)...",
            ).replace("{n}", String(postTries)),
          )
          // A refused resume surfaces the backend's real reason.
          state = await deps.control({ ...request!, stage: "resume" })
          if (state.stage !== "upload" || !state.upload_url || !state.fields)
            break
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
    if (state.stage !== "confirmed" || !state.file_id) {
      if (postTries > 2 && lastHost) {
        throw new Error(
          msg(
            deps.tr,
            "home.upload.post_stall_failed",
            "115 direct transfer kept stalling ({n} attempts). The browser could not push the file to {host} in time. If a proxy is active, route *.aliyuncs.com directly, then retry.",
          )
            .replace("{n}", String(postTries))
            .replace("{host}", lastHost),
        )
      }
      throw new Error(
        msg(
          deps.tr,
          "home.upload.post_unconfirmed",
          "115 registration not confirmed. Retry only re-checks the status; data that 115 did not register cannot be cleaned up here.",
        ),
      )
    }
    return undefined
  } finally {
    setUpload("cancel", undefined)
    if (state?.stage === "confirmed" && state.file_id) setUpload("msg", "")
    setUpload("indeterminate", false)
  }
}

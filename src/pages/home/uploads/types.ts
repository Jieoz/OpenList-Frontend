import { SeedFormat, SeedHashMatrix } from "~/types"
import type { SetStoreFunction } from "solid-js/store"

export interface UploadSeedOptions {
  formats: SeedFormat[]
  hash_matrix: SeedHashMatrix
  piece_size: number
}

export const seedUploadHeaders = (
  options?: UploadSeedOptions,
): Record<string, string> => {
  if (!options?.formats.length) return {}
  return {
    "X-Seed-Sidecars": options.formats.join(","),
    "X-Seed-Hash-Matrix": encodeURIComponent(
      JSON.stringify(options.hash_matrix),
    ),
    "X-Seed-Piece-Size": String(options.piece_size),
  }
}

type Status =
  "pending" | "hashing" | "uploading" | "backending" | "success" | "error"
export interface UploadFileProps {
  name: string
  path: string
  size: number
  progress: number
  speed: number
  status: Status
  msg?: string
  // 115 POST has no readable transport progress. Retry only reconciles status.
  indeterminate?: boolean
  cancel?: () => void
}
export const StatusBadge = {
  pending: "neutral",
  hashing: "warning",
  uploading: "info",
  backending: "info",
  success: "success",
  error: "danger",
} as const
export type SetUpload = (key: keyof UploadFileProps, value: any) => void
export const setUploadValue = (
  setter: SetStoreFunction<{ uploads: UploadFileProps[] }>,
  path: string,
  key: keyof UploadFileProps,
  value: any,
) =>
  setter(
    "uploads",
    (upload) => upload.path === path,
    key,
    () => value,
  )
export type Upload = (
  uploadPath: string,
  file: File,
  setUpload: SetUpload,
  asTask: boolean,
  overwrite: boolean,
  rapid: boolean,
  seedOptions?: UploadSeedOptions,
) => Promise<Error | undefined>

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export function fileContentHash(contents: string): string {
  return bytesToHex(sha256(utf8ToBytes(contents)));
}

export function projectFileCacheKey(cwd: string, relativePath: string, contents: string): string {
  return `${cwd}:${relativePath}:${contents.length}:${fileContentHash(contents)}`;
}

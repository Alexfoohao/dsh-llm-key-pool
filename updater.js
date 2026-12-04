// llm-key-pool 的自更新组件。
//
// 为什么插件要自己管更新：DSH 的「发现」页只会把**从 Git 提交安装**的组合包
// 换成更新的提交；本插件是以本地目录（link:）装进来的，那边永远显示「已安装」，
// 不会提示新版。所以版本检查、下载、校验、替换必须由插件自己做。
//
// 设计约束（都是实测得来的）：
//
//   1. 只信自己的发布源：索引和 tgz 都必须在 allowHosts 里，跳别的主机一律拒。
//   2. 完整性必须自证：边车 .sha256 里的值要和下载到的字节对得上，否则不落盘。
//      没有边车文件就当"校验不了"，直接放弃这次更新 —— 宁可停在旧版。
//   3. 解包不依赖任何第三方库：tgz 就是 gzip + tar，用 node:zlib 解压，自己走
//      tar 头。少一个依赖，装到别人机器上就少一个装不上的理由。
//   4. 解包必须防路径穿越：出现绝对路径、`..`、盘符的条目整包作废。
//   5. 换文件前先备份整个目录。装坏了能原地回滚，不用让用户去翻回收站。
//   6. 更新只改磁盘，不让运行中的进程换代码。装完标记 pendingRestart，界面提示
//      重启 DS Bot 才生效 —— 重启是停机动作，不能由插件偷偷做。

import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

/** 发布主机白名单：索引和 tgz 都必须落在这里。 */
export const DEFAULT_ALLOW_HOSTS = ['mymota.pro']

/** 默认索引地址。 */
export const DEFAULT_INDEX_URL = 'https://mymota.pro/dsh/index.json'

/** 索引里找不到说明时的兜底：站点固定的最新包路径。 */
export const LATEST_PATH = 'latest'

// ---------- 版本号 ----------

/**
 * 只比 semver 主次修订。返回 -1 / 0 / 1。
 * 预发布（0.6.0-beta.1）排在正式版之前。解析不了的一律当 0.0.0，
 * 这样"本地是脏版本号"时不会把自己判成最新版而永远不更新。
 */
export function compareVersions(left, right) {
  const parse = (value) => {
    const text = String(value ?? '').trim().replace(/^v/i, '')
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text)
    if (match === null) return { core: [0, 0, 0], pre: null, ok: false }
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])],
      pre: match[4] === undefined ? null : match[4],
      ok: true,
    }
  }
  const a = parse(left)
  const b = parse(right)
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1
  }
  // 正式版 > 任何同号的预发布。
  if (a.pre === null && b.pre === null) return 0
  if (a.pre === null) return 1
  if (b.pre === null) return -1
  return a.pre === b.pre ? 0 : (a.pre < b.pre ? -1 : 1)
}

// ---------- 地址与索引 ----------

/** 只允许 https + 白名单主机；返回解析后的 URL，不合格返回 undefined。 */
export function trustedUrl(raw, allowHosts = DEFAULT_ALLOW_HOSTS) {
  let url
  try {
    url = new URL(String(raw ?? ''))
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:') return undefined
  if (!allowHosts.includes(url.hostname)) return undefined
  if (url.username !== '' || url.password !== '') return undefined
  return url
}

/**
 * 从索引里取这个包的最新版本。
 * 索引格式 1 里每个插件带 versions 数组，可能有多条（我们发布时只留最新一版，
 * 但别人的索引不一定）。这里取版本号最高的那条，不赖数组顺序。
 */
export function pickLatestFromIndex(index, packageName) {
  const plugins = Array.isArray(index?.plugins) ? index.plugins : []
  const plugin = plugins.find(item => item !== null && typeof item === 'object' && item.name === packageName)
  if (plugin === undefined) return undefined
  const versions = Array.isArray(plugin.versions) ? plugin.versions : []
  let best
  for (const entry of versions) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.version !== 'string' || entry.version.length === 0) continue
    if (best === undefined || compareVersions(entry.version, best.version) > 0) best = entry
  }
  if (best === undefined) return undefined
  return {
    version: best.version,
    publishTimestamp: typeof best.publishTimestamp === 'number' ? best.publishTimestamp : undefined,
    source: best.source,
    repositoryUrl: typeof plugin.repository?.url === 'string' ? plugin.repository.url : undefined,
  }
}

/** 给某个版本拼下载地址：优先站点固定路径，其次 packages/ 里按版本名。 */
export function tarballCandidates(indexUrl, packageName, version) {
  const base = new URL('.', indexUrl)
  const file = `${packageName}-${version}.tgz`
  return [
    new URL(`${LATEST_PATH}/${file}`, base).href,
    new URL(`packages/${file}`, base).href,
  ]
}

// ---------- sha256 边车 ----------

/**
 * 解析 `.sha256` 文件。标准格式是「<64 位十六进制><两个空格><文件名>」，
 * 但也见过只有哈希的、带 `SHA256 (file) = hash` 的。这里只认前 64 位
 * 十六进制，其余不管。
 */
export function parseSha256Sidecar(text) {
  const match = /([0-9a-fA-F]{64})/.exec(String(text ?? ''))
  return match === null ? undefined : match[1].toLowerCase()
}

export function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

// ---------- tar ----------

function readOctal(buffer, start, length) {
  // tar 的数字字段是八进制 ASCII，可能带尾部 NUL / 空格；也见过用 0x80 打头的
  // base-256 表示超大数 —— 插件包根本到不了 8GB，遇到就直接判 0。
  const slice = buffer.subarray(start, start + length)
  if (slice.length === 0) return 0
  if ((slice[0] & 0x80) !== 0) return 0
  let text = ''
  for (const byte of slice) {
    if (byte === 0) break
    text += String.fromCharCode(byte)
  }
  text = text.trim()
  if (text === '') return 0
  const value = Number.parseInt(text, 8)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

function readString(buffer, start, length) {
  const slice = buffer.subarray(start, start + length)
  let end = slice.indexOf(0)
  if (end < 0) end = slice.length
  return slice.subarray(0, end).toString('utf8')
}

function parsePax(data) {
  // pax 头：每条记录是「<长度> <键>=<值>\n」，长度含自己这一行。
  const out = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space < 0) break
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const line = data.subarray(space + 1, offset + length - 1).toString('utf8')
    const eq = line.indexOf('=')
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1)
    offset += length
  }
  return out
}

/**
 * 把 tar 缓冲拆成条目列表。只取普通文件和目录，软链/设备一律丢弃 ——
 * 插件包里不该有它们，出现就是有人在搞事。
 *
 * @returns {{ files: Array<{path: string, data: Buffer, mode: number}>, skipped: number }}
 */
export function parseTar(buffer) {
  const files = []
  let skipped = 0
  let offset = 0
  let longName
  let paxPath
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    // 结尾是两个全零块。
    if (header.every(byte => byte === 0)) break
    const size = readOctal(header, 124, 12)
    const typeflag = String.fromCharCode(header[156] || 0x30)
    const bodyStart = offset + 512
    const body = buffer.subarray(bodyStart, bodyStart + size)
    if (bodyStart + size > buffer.length) break

    if (typeflag === 'L') {
      // GNU 长文件名：这一块的内容就是下一个条目的名字。
      longName = body.toString('utf8').replace(/\0+$/, '')
    } else if (typeflag === 'x') {
      paxPath = parsePax(body).path
    } else if (typeflag === 'g') {
      // 全局 pax 头，插件包里用不到，跳过。
    } else if (typeflag === '0' || typeflag === '\0' || typeflag === '7') {
      const prefix = readString(header, 345, 155)
      let name = paxPath ?? longName ?? readString(header, 0, 100)
      if (paxPath === undefined && longName === undefined && prefix.length > 0) name = `${prefix}/${name}`
      longName = undefined
      paxPath = undefined
      if (name.length > 0 && !name.endsWith('/')) {
        files.push({ path: name, data: Buffer.from(body), mode: readOctal(header, 100, 8) })
      }
    } else if (typeflag === '5') {
      longName = undefined
      paxPath = undefined
    } else {
      skipped += 1
      longName = undefined
      paxPath = undefined
    }
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return { files, skipped }
}

/**
 * 判断条目路径是否安全：必须是相对路径、不出当前目录、不带盘符。
 * Windows 上反斜杠也是分隔符，所以要一并看。
 */
export function safeEntryPath(raw) {
  const text = String(raw ?? '').replace(/\\/g, '/')
  if (text.length === 0) return undefined
  if (text.startsWith('/')) return undefined
  if (text.includes('\0')) return undefined
  if (/^[A-Za-z]:/.test(text)) return undefined
  const normalized = posix.normalize(text)
  if (normalized.startsWith('../') || normalized === '..') return undefined
  if (normalized.startsWith('/')) return undefined
  return normalized
}

/**
 * 剥掉 tar 里的顶层目录（npm pack 会包一层 `package/`），返回相对插件根的文件表。
 * 任何一条路径不安全就整包作废 —— 半个包比没有包更危险。
 */
export function unpackBundle(gzipped) {
  let tar
  try {
    tar = gunzipSync(gzipped)
  } catch (error) {
    throw new Error(`安装包解压失败（不是有效的 gzip）：${error?.message ?? error}`)
  }
  const { files } = parseTar(tar)
  if (files.length === 0) throw new Error('安装包里没有文件')
  // 找顶层公共目录：npm 的包固定是 package/，但也容忍没有外层目录的包。
  const roots = new Set()
  for (const file of files) {
    const safe = safeEntryPath(file.path)
    if (safe === undefined) throw new Error(`安装包含有不安全的路径：${file.path}`)
    roots.add(safe.includes('/') ? safe.slice(0, safe.indexOf('/')) : '')
  }
  const strip = roots.size === 1 && !roots.has('') ? [...roots][0] : undefined
  const out = []
  for (const file of files) {
    const safe = safeEntryPath(file.path)
    if (strip !== undefined) {
      if (!safe.startsWith(`${strip}/`)) throw new Error(`安装包结构不对：${safe} 不在 ${strip}/ 下`)
      out.push({ path: safe.slice(strip.length + 1), data: file.data })
    } else {
      out.push({ path: safe, data: file.data })
    }
  }
  return out
}

// ---------- 下载 ----------

/**
 * 抓一个 URL。默认用全局 fetch（Node 18+/Electron 都有），超时自己控。
 * 返回 { ok, status, text(), buffer() }。
 */
export async function httpGet(url, options = {}) {
  const { timeoutMs = 20000, fetchImpl = globalThis.fetch, maxBytes = 32 * 1024 * 1024 } = options
  if (typeof fetchImpl !== 'function') throw new Error('这个运行环境没有 fetch，无法检查更新')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-llm-key-pool-updater' },
    })
    const status = response.status
    const buffer = async () => {
      const array = new Uint8Array(await response.arrayBuffer())
      if (array.byteLength > maxBytes) throw new Error(`响应太大：${array.byteLength} 字节`)
      return Buffer.from(array.buffer, array.byteOffset, array.byteLength)
    }
    return {
      ok: response.ok === true,
      status,
      buffer,
      text: async () => (await buffer()).toString('utf8'),
    }
  } finally {
    clearTimeout(timer)
  }
}

// ---------- 检查 ----------

/**
 * 查一次有没有新版。返回结构化结论，不抛异常（网络问题也当结论报出去，
 * 免得调用方为了"查不到"再包一层 try）。
 *
 * @returns {{
 *   ok: boolean,
 *   currentVersion: string,
 *   latestVersion?: string,
 *   newer?: boolean,
 *   tarballUrl?: string,
 *   error?: string,
 *   checkedAt: number,
 * }}
 */
export async function checkUpdate(options) {
  const {
    packageName,
    currentVersion,
    indexUrl = DEFAULT_INDEX_URL,
    allowHosts = DEFAULT_ALLOW_HOSTS,
    fetchImpl,
    timeoutMs,
  } = options
  const checkedAt = Date.now()
  const trustedIndex = trustedUrl(indexUrl, allowHosts)
  if (trustedIndex === undefined) {
    return { ok: false, error: `更新源地址不可信：${indexUrl}`, currentVersion, checkedAt }
  }
  let index
  try {
    const response = await httpGet(trustedIndex.href, { fetchImpl, timeoutMs })
    if (!response.ok) {
      return { ok: false, error: `更新源返回 HTTP ${response.status}`, currentVersion, checkedAt }
    }
    index = JSON.parse(await response.text())
  } catch (error) {
    const reason = error?.name === 'AbortError' ? '请求更新源超时' : String(error?.message ?? error)
    return { ok: false, error: `读不到更新源：${reason}`, currentVersion, checkedAt }
  }
  const latest = pickLatestFromIndex(index, packageName)
  if (latest === undefined) {
    return { ok: false, error: '更新源里没有这个插件', currentVersion, checkedAt }
  }
  const newer = compareVersions(latest.version, currentVersion) > 0
  return {
    ok: true,
    currentVersion,
    latestVersion: latest.version,
    newer,
    publishTimestamp: latest.publishTimestamp,
    tarballUrl: newer ? tarballCandidates(trustedIndex.href, packageName, latest.version)[0] : undefined,
    tarballUrlFallback: newer ? tarballCandidates(trustedIndex.href, packageName, latest.version)[1] : undefined,
    repositoryUrl: latest.repositoryUrl,
    checkedAt,
  }
}

/**
 * 下载并核对一个包：先试主地址，失败再试备用地址；SHA256 必须与边车一致。
 * 返回 Buffer。任何一步不对就抛错，绝不返回"大概能用"的字节。
 */
export async function downloadVerified(urls, options = {}) {
  const { allowHosts = DEFAULT_ALLOW_HOSTS, fetchImpl, timeoutMs } = options
  const problems = []
  let buffer
  let usedUrl
  for (const candidate of urls) {
    if (candidate === undefined) continue
    const trusted = trustedUrl(candidate, allowHosts)
    if (trusted === undefined) {
      problems.push(`${candidate} 不在信任列表里`)
      continue
    }
    try {
      const response = await httpGet(trusted.href, { fetchImpl, timeoutMs })
      if (!response.ok) {
        problems.push(`${trusted.href} 返回 HTTP ${response.status}`)
        continue
      }
      buffer = await response.buffer()
      usedUrl = trusted.href
      break
    } catch (error) {
      problems.push(`${trusted.href}：${error?.message ?? error}`)
    }
  }
  if (buffer === undefined || usedUrl === undefined) {
    throw new Error(`下载安装包失败：${problems.join('；')}`)
  }

  // 边车校验。取不到就放弃 —— 没有完整性证明的包不该被写进程序目录。
  let expected
  try {
    const sidecar = await httpGet(`${usedUrl}.sha256`, { fetchImpl, timeoutMs })
    if (sidecar.ok) expected = parseSha256Sidecar(await sidecar.text())
  } catch {
    expected = undefined
  }
  if (expected === undefined) {
    throw new Error('拿不到安装包的 SHA256 校验值，为避免装进坏包，这次不更新')
  }
  const actual = sha256Of(buffer)
  if (actual !== expected) {
    throw new Error(`安装包校验失败：期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`)
  }
  return { buffer, url: usedUrl, sha256: actual }
}

// ---------- 落盘 ----------

function stamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 目录里现有文件（递归、相对路径、统一用 `/`）。 */
async function listTree(root) {
  const out = []
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else out.push(relative(root, full).split(sep).join('/'))
    }
  }
  await walk(root)
  return out
}

/**
 * 把一个包换进插件目录。
 *
 * 顺序刻意这样排：先在旁边解到临时目录并核对 package.json（名字、版本都对），
 * 再备份现目录，最后整目录替换。中途任何一步失败，现目录都还在原位。
 *
 * @returns {{ installedVersion: string, backupPath?: string, removed: string[], written: number }}
 */
export async function installBundle(options) {
  const { targetDir, buffer, expectName, expectVersion, stampText } = options
  const files = unpackBundle(buffer)
  const manifest = files.find(file => file.path === 'package.json')
  if (manifest === undefined) throw new Error('安装包里没有 package.json')
  let parsed
  try {
    parsed = JSON.parse(manifest.data.toString('utf8'))
  } catch (error) {
    throw new Error(`安装包的 package.json 读不了：${error?.message ?? error}`)
  }
  if (expectName !== undefined && parsed.name !== expectName) {
    throw new Error(`安装包里的包名是 ${parsed.name}，不是 ${expectName}`)
  }
  if (expectVersion !== undefined && parsed.version !== expectVersion) {
    throw new Error(`安装包里的版本是 ${parsed.version}，不是 ${expectVersion}`)
  }

  const root = resolve(targetDir)
  const staging = `${root}.incoming-${stampText ?? stamp()}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    for (const file of files) {
      const destination = join(staging, file.path)
      const relativePath = relative(staging, destination)
      // 二次确认：join 之后仍然必须在 staging 里面。
      if (relativePath.startsWith('..') || resolve(destination) === resolve(staging)) {
        throw new Error(`安装包含有不安全的路径：${file.path}`)
      }
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, file.data)
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }

  const before = existsSync(root) ? await listTree(root) : []
  const backupPath = existsSync(root) ? `${root}.bak-${expectVersion ?? parsed.version}-${stampText ?? stamp()}` : undefined
  if (backupPath !== undefined) {
    rmSync(backupPath, { recursive: true, force: true })
    renameSync(root, backupPath)
  }
  try {
    renameSync(staging, root)
  } catch (error) {
    // 换目录失败就把备份挪回去，绝不让插件目录空着。
    if (backupPath !== undefined) {
      try { renameSync(backupPath, root) } catch { /* 尽力而为 */ }
    }
    rmSync(staging, { recursive: true, force: true })
    throw new Error(`替换插件目录失败：${error?.message ?? error}`)
  }
  const after = new Set(files.map(file => file.path))
  return {
    installedVersion: parsed.version,
    backupPath,
    removed: before.filter(path => !after.has(path)),
    written: files.length,
  }
}

/** 从磁盘读某个目录里 package.json 的版本（判断"装进去的"和"跑着的"是否一致）。 */
export function readVersionAt(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}
